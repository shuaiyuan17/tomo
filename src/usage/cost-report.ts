import type {
  WebCost, WebCostCategory, WebCostCron, WebCostDay, WebCostGlance, WebCostGroup, WebCostHour, WebCostLimits, WebCostModel, WebCostPeriod, WebCostPlace,
  WebCostSession, WebCostSplit, WebCostTask, WebCostTasks, WebCostTurn,
} from "../web/protocol.js";
import type { CostRow, LedgerReader } from "./ledger-reader.js";
import { addDays, daysBetween, localParts } from "./local-time.js";
import { normalizeModelId } from "../models.js";
import { taskSessionKey } from "../sessions/keys.js";

/** Longest range one request may ask for, in days. */
export const MAX_RANGE_DAYS = 400;
/** Default range: the last 30 days, today included. */
export const DEFAULT_RANGE_DAYS = 30;
const DEFAULT_TOP_TURNS = 10;
const MAX_TOP_TURNS = 50;
/** Label of the scheduled turns that have no cron job. */
export const OTHER_SCHEDULED = "Other scheduled";
/** A row's cost minus its models' is this close to 0 when they agree: a sum of floats, not money. */
const FLOAT_NOISE_USD = 1e-6;

export interface SessionLabel { id?: string; label: string; kind: WebCostSession["kind"] }

export type PlaceLabel = Pick<WebCostPlace, "id" | "kind" | "label" | "icon" | "deleted"> & { /** The group itself, whose daily cap `dailyBudgets` holds. */ groupKey?: string };

export interface CostReportOptions {
  from: string;
  to: string;
  timeZone: string;
  now: number;
  top?: number;
  /** Display name, web id and kind of a ledger session key. */
  describeSession: (sessionKey: string) => SessionLabel;
  limits?: WebCostLimits | null;
  /** A sub-session's title; undefined once its record is gone. */
  taskTitle?: (taskId: string) => string | undefined;
  /** Where a row's cost counts. Absent: no places list. */
  placeOf?: (row: CostRow) => PlaceLabel;
  /** Only this place's rows, in every figure but `recordedSince`. */
  place?: string;
  /** Sub-sessions' turns, and the turns run for them, in topTurns (default yes). */
  topTasks?: boolean;
  /**
   * The group whose spend a row is: its own session's and that of the
   * sub-sessions it owns. Absent: no Groups list.
   */
  groupOf?: (row: CostRow) => string | undefined;
  /** A group's daily cap from its policy (`budget.dailyUsd`), if any. Groups with one are listed even before they spend. */
  dailyBudgets?: ReadonlyMap<string, number>;
}

const split = (): WebCostSplit => ({ you: 0, background: 0, scheduled: 0, tasks: 0 });

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const upper = sorted[mid];
  const lower = sorted.length % 2 ? upper : sorted[mid - 1];
  return upper === undefined || lower === undefined ? NaN : (lower + upper) / 2;
}

interface DayAcc { costUsd: number; turns: number; byCategory: WebCostSplit; overcounted: boolean; backfilled: boolean }

/** The ledger month files (`YYYY-MM.ndjson`) that can hold rows of local dates `from`–`to`. */
function monthFilesFor(files: readonly string[], from: string, to: string): string[] {
  // A month file is named by the writer's local month; the owner's zone may
  // differ by up to a day, so take one day of slack on each side.
  const lo = addDays(from, -1).slice(0, 7);
  const hi = addDays(to, 1).slice(0, 7);
  return files.filter((f) => { const month = f.slice(0, 7); return month >= lo && month <= hi; });
}

/** Over-counted days are summed but never compared (typical, busiest, weekly ratios skip them). */
export function buildCostReport(reader: LedgerReader, options: CostReportOptions): WebCost {
  const { from, to, timeZone, now } = options;
  const today = localParts(now, timeZone).date;
  const glanceFrom = addDays(today, -29);
  const { months, backfill } = ledgerRows(reader, [from, to], [glanceFrom, today]);
  const recordedSince = earliestTs([months[0] ?? [], backfill]);
  const firstRecorded = recordedSince === null ? null : localParts(recordedSince, timeZone).date;
  const tally = new CostTally(options, { from, to, glanceFrom, today });
  for (const rows of [...months, backfill]) {
    for (const row of rows) {
      const { date, hour } = localParts(row.ts, timeZone);
      tally.add(row, date, hour);
    }
  }
  return tally.report(recordedSince, firstRecorded);
}

/**
 * The rows of the month files that can hold the range's and the glance's
 * dates, and of the earliest file (since when anything is recorded); and the
 * history rebuilt from the activity log (backfill.ndjson), all before the
 * ledger started, so it never overlaps the month files.
 */
function ledgerRows(reader: LedgerReader, range: [string, string], glance: [string, string]): { months: CostRow[][]; backfill: CostRow[] } {
  const files = reader.files();
  const wanted = new Set([...monthFilesFor(files, ...range), ...monthFilesFor(files, ...glance)]);
  const [firstFile] = files;
  if (firstFile !== undefined) wanted.add(firstFile);
  return { months: reader.rows(files.filter((f) => wanted.has(f))), backfill: reader.backfillRows() };
}

function earliestTs(perFile: readonly CostRow[][]): number | null {
  let earliest: number | null = null;
  for (const rows of perFile) {
    for (const row of rows) if (earliest === null || row.ts < earliest) earliest = row.ts;
  }
  return earliest;
}

/** The report's sums, one ledger row at a time: a row counts for the glance (the last 30 days), the range, or both. */
class CostTally {
  private readonly days = new Map<string, DayAcc>();
  private readonly hours: WebCostHour[] = Array.from({ length: 24 }, (_, hour) => ({ hour, costUsd: 0, turns: 0, byCategory: split() }));
  private readonly sessions = new Map<string, WebCostSession & { key: string }>();
  private readonly crons = new Map<string, WebCostCron>();
  private readonly models = new Map<string, WebCostModel>();
  private readonly tasks = new Map<string, WebCostTask>();
  private readonly cloud = new Map<string, WebCost["cloud"]["list"][number]>();
  private readonly groups = new Map<string, WebCostGroup>();
  private readonly places = new Map<string, { label: PlaceLabel; costUsd: number }>();
  private unattributedRelayCostUsd = 0;
  private readonly totals = { costUsd: 0, turns: 0, byCategory: split(), overcountedCostUsd: 0 };
  private unsplitCostUsd = 0;
  private unsplitTurns = 0;
  private readonly unsplitByCategory = split();
  private readonly top: number;
  /** The costliest turns in the range, highest first. */
  private readonly topRows: { row: CostRow; date: string }[] = [];

  constructor(private readonly options: CostReportOptions, private readonly window: { from: string; to: string; glanceFrom: string; today: string }) {
    this.top = Math.min(Math.max(options.top ?? DEFAULT_TOP_TURNS, 0), MAX_TOP_TURNS);
    if (options.groupOf && options.place === undefined) for (const key of options.dailyBudgets?.keys() ?? []) this.group(key);
  }

  add(row: CostRow, date: string, hour: number): void {
    const { from, to, glanceFrom, today } = this.window;
    const inGlance = date >= glanceFrom && date <= today;
    const inRange = date >= from && date <= to;
    if (!inGlance && !inRange) return;
    const place = this.options.placeOf?.(row);
    if (this.options.place !== undefined && place?.id !== this.options.place) return;
    if (row.cloud) {
      if (inRange) this.addCloud(row);
      return;
    }
    const groupKey = this.options.groupOf?.(row);
    if (groupKey !== undefined) {
      // Today as a budget counts it: the owner's day, cloud tasks aside (above).
      const group = this.group(groupKey);
      if (date === today) group.todayUsd += row.costUsd;
      if (inRange) { group.costUsd += row.costUsd; group.turns++; }
    }
    this.addToDay(row, date);
    if (!inRange) return;
    this.totals.costUsd += row.costUsd;
    this.totals.turns++;
    this.totals.byCategory[row.category] += row.costUsd;
    if (row.overcounted) this.totals.overcountedCostUsd += row.costUsd;
    const h = this.hours[hour];
    if (h) {
      h.costUsd += row.costUsd;
      h.turns++;
      h.byCategory[row.category] += row.costUsd;
    }
    if (place) this.addToPlace(row, place);
    this.addToSession(row);
    this.addToTask(row);
    if (row.category === "scheduled") this.addToCron(row);
    this.addToModels(row);
    if (this.options.topTasks !== false || row.category !== "tasks") this.keepIfTop(row, date);
  }

  private addToPlace(row: CostRow, label: PlaceLabel): void {
    let place = this.places.get(label.id);
    if (!place) this.places.set(label.id, place = { label, costUsd: 0 });
    place.costUsd += row.costUsd;
  }

  private placeList(): WebCostPlace[] {
    const last = ({ label }: { label: PlaceLabel }) => (label.kind === "cleared" ? 2 : label.kind === "other" ? 1 : 0);
    return [...this.places.values()].sort((a, b) => last(a) - last(b) || b.costUsd - a.costUsd).map(({ label: { groupKey, ...label }, costUsd }) => {
      const group = groupKey === undefined ? undefined : this.groups.get(groupKey);
      return { ...label, costUsd, ...(group?.dailyUsd !== undefined ? { budget: { todayUsd: group.todayUsd, dailyUsd: group.dailyUsd } } : {}) };
    });
  }

  private addCloud(row: CostRow): void {
    const id = row.taskId ?? row.sessionKey;
    let task = this.cloud.get(id);
    if (!task) this.cloud.set(id, task = { id, label: this.options.describeSession(row.sessionKey).label, ...this.title(id), costUsd: 0 });
    task.costUsd += row.costUsd;
  }

  private title(taskId: string): { title?: string } {
    const title = this.options.taskTitle?.(taskId);
    return title === undefined ? {} : { title };
  }

  private group(key: string): WebCostGroup {
    let group = this.groups.get(key);
    if (!group) {
      const { id, label } = this.options.describeSession(key);
      const daily = this.options.dailyBudgets?.get(key);
      this.groups.set(key, group = { ...(id ? { id } : {}), label, costUsd: 0, turns: 0, todayUsd: 0, ...(daily !== undefined ? { dailyUsd: daily } : {}) });
    }
    return group;
  }

  private addToDay(row: CostRow, date: string): void {
    let day = this.days.get(date);
    if (!day) this.days.set(date, day = { costUsd: 0, turns: 0, byCategory: split(), overcounted: false, backfilled: false });
    day.costUsd += row.costUsd;
    day.turns++;
    day.byCategory[row.category] += row.costUsd;
    if (row.overcounted) day.overcounted = true;
    if (row.backfilled) day.backfilled = true;
  }

  private addToSession(row: CostRow): void {
    let session = this.sessions.get(row.sessionKey);
    if (!session) {
      const label = this.options.describeSession(row.sessionKey);
      this.sessions.set(row.sessionKey, session = { key: row.sessionKey, ...label, costUsd: 0, turns: 0, byCategory: split() });
    }
    session.costUsd += row.costUsd;
    session.turns++;
    session.byCategory[row.category] += row.costUsd;
  }

  /** A task's own turns, and the relay turns that name it; a relay turn that names none is counted apart. */
  private addToTask(row: CostRow): void {
    if (row.source === "task" && row.taskId) {
      const task = this.task(row.taskId);
      task.selfCostUsd += row.costUsd;
      task.costUsd += row.costUsd;
      task.turns++;
    } else if (row.source === "task-relay") {
      if (row.taskId) {
        const task = this.task(row.taskId);
        task.relayCostUsd += row.costUsd;
        task.costUsd += row.costUsd;
      } else {
        this.unattributedRelayCostUsd += row.costUsd;
      }
    }
  }

  private task(id: string): WebCostTask {
    let task = this.tasks.get(id);
    if (!task) this.tasks.set(id, task = { id, label: this.options.describeSession(taskSessionKey(id)).label, ...this.title(id), costUsd: 0, selfCostUsd: 0, relayCostUsd: 0, turns: 0 });
    return task;
  }

  /** A scheduled turn, under its cron job (named by its latest name), or under OTHER_SCHEDULED without one. */
  private addToCron(row: CostRow): void {
    const jobKey = row.source === "cron" && (row.jobId || row.jobName) ? `job:${row.jobId ?? row.jobName}` : "other";
    let cron = this.crons.get(jobKey);
    if (!cron) this.crons.set(jobKey, cron = jobKey === "other"
      ? { jobId: null, name: OTHER_SCHEDULED, costUsd: 0, runs: 0 }
      : { jobId: row.jobId ?? null, name: row.jobName ?? row.jobId!, costUsd: 0, runs: 0 });
    cron.costUsd += row.costUsd;
    cron.runs++;
    if (jobKey !== "other" && row.jobName) cron.name = row.jobName;
  }

  private addToModels(row: CostRow): void {
    // What the row's models do not account for: all of it without a split, else nothing unless the two disagree.
    let unsplit = row.costUsd;
    if (row.models) {
      // Older turns logged a natively 1M model with its `[1m]` tag
      // (`claude-opus-5-5[1m]`): one row per model, a turn counted once.
      const counted = new Set<string>();
      for (const [rawId, m] of Object.entries(row.models)) {
        const id = normalizeModelId(rawId);
        let model = this.models.get(id);
        if (!model) this.models.set(id, model = { model: id, costUsd: 0, turns: 0, byCategory: split(), tokens: { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 } });
        model.costUsd += m.costUsd;
        model.byCategory[row.category] += m.costUsd;
        unsplit -= m.costUsd;
        if (!counted.has(id)) { counted.add(id); model.turns++; }
        model.tokens.input += m.input;
        model.tokens.output += m.output;
        model.tokens.cacheRead += m.cacheRead;
        model.tokens.cacheCreated += m.cacheCreated;
      }
    } else {
      this.unsplitTurns++;
    }
    if (Math.abs(unsplit) > FLOAT_NOISE_USD) {
      this.unsplitCostUsd += unsplit;
      this.unsplitByCategory[row.category] += unsplit;
    }
  }

  private keepIfTop(row: CostRow, date: string): void {
    const { top, topRows } = this;
    const lowest = topRows.at(-1);
    if (top > 0 && (topRows.length < top || (lowest !== undefined && row.costUsd > lowest.row.costUsd))) {
      // Kept highest first: the new row goes before the first one it beats.
      const beaten = topRows.findIndex((t) => t.row.costUsd < row.costUsd);
      topRows.splice(beaten === -1 ? topRows.length : beaten, 0, { row, date });
      if (topRows.length > top) topRows.pop();
    }
  }

  report(recordedSince: number | null, firstRecorded: string | null): WebCost {
    const { from, to, timeZone, now } = this.options;
    const byCost = <T extends { costUsd: number }>(a: T, b: T) => b.costUsd - a.costUsd;
    return {
      from, to, timeZone, recordedSince,
      totals: this.totals,
      days: this.span(from, to, firstRecorded),
      hours: this.hours,
      sessions: [...this.sessions.values()].sort(byCost).map(({ key: _key, ...s }) => s),
      tasks: taskTotals([...this.tasks.values()].sort(byCost), this.unattributedRelayCostUsd),
      crons: [...this.crons.values()].sort(byCost),
      groups: [...this.groups.values()].sort(byCost),
      ...(this.options.placeOf ? { places: this.placeList() } : {}),
      models: [...this.models.values()].sort(byCost),
      unsplitCostUsd: this.unsplitCostUsd,
      unsplitTurns: this.unsplitTurns,
      unsplitByCategory: this.unsplitByCategory,
      cloud: { costUsd: [...this.cloud.values()].reduce((sum, c) => sum + c.costUsd, 0), list: [...this.cloud.values()].sort(byCost) },
      topTurns: this.topRows.map(({ row, date }) => turnOut(row, date, this.options.describeSession(row.sessionKey))),
      glance: this.glance(firstRecorded),
      limits: this.options.limits ?? null,
      generatedAt: now,
    };
  }

  private glance(firstRecorded: string | null): WebCostGlance {
    const { glanceFrom, today } = this.window;
    const period = (a: string, b: string): WebCostPeriod => {
      const list = this.span(a, b, firstRecorded);
      return { from: a, to: b, costUsd: list.reduce((s, d) => s + d.costUsd, 0), comparable: !list.some((d) => d.overcounted) };
    };
    const thisWeek = period(addDays(today, -6), today);
    const lastWeek = period(addDays(today, -13), addDays(today, -7));
    const fair = this.span(glanceFrom, today, firstRecorded).filter((d) => d.recorded && !d.overcounted);
    const busiest = fair.reduce<WebCostDay | null>((best, d) => (!best || d.costUsd > best.costUsd ? d : best), null);
    return {
      today,
      thisWeek,
      lastWeek,
      weekRatio: thisWeek.comparable && lastWeek.comparable && lastWeek.costUsd > 0 ? thisWeek.costUsd / lastWeek.costUsd : null,
      last30: period(glanceFrom, today),
      typicalDay: fair.length > 0 ? { costUsd: median(fair.map((d) => d.costUsd)), days: fair.length } : null,
      busiestDay: busiest ? { date: busiest.date, costUsd: busiest.costUsd } : null,
    };
  }

  /** Every date from `a` to `b`, with nothing spent on a date no row fell on. */
  private span(a: string, b: string, firstRecorded: string | null): WebCostDay[] {
    return Array.from({ length: daysBetween(a, b) + 1 }, (_, i) => this.day(addDays(a, i), firstRecorded));
  }

  private day(date: string, firstRecorded: string | null): WebCostDay {
    const acc = this.days.get(date);
    const recorded = firstRecorded !== null && date >= firstRecorded && date <= this.window.today;
    return { date, costUsd: acc?.costUsd ?? 0, turns: acc?.turns ?? 0, byCategory: acc?.byCategory ?? split(), recorded,
      overcounted: acc?.overcounted ?? false, backfilled: acc?.backfilled ?? false };
  }
}

function taskTotals(list: WebCostTask[], unattributedRelayCostUsd: number): WebCostTasks {
  return {
    list,
    selfCostUsd: list.reduce((sum, t) => sum + t.selfCostUsd, 0),
    relayCostUsd: list.reduce((sum, t) => sum + t.relayCostUsd, 0),
    unattributedRelayCostUsd,
  };
}

function turnOut(row: CostRow, date: string, session: SessionLabel): WebCostTurn {
  return {
    ts: row.ts, date, session, category: row.category as WebCostCategory, source: row.source,
    ...(row.taskId ? { taskId: row.taskId } : {}),
    ...(row.jobName ? { jobName: row.jobName } : {}),
    costUsd: row.costUsd,
    ...(row.durationMs !== undefined ? { durationMs: row.durationMs } : {}),
    ...(row.tools !== undefined ? { tools: row.tools } : {}),
    ...(row.numTurns !== undefined ? { numTurns: row.numTurns } : {}),
    ...(row.trigger ? { trigger: row.trigger } : {}),
    ...(row.overcounted ? { overcounted: true as const } : {}),
    ...(row.backfilled ? { backfilled: true as const } : {}),
  };
}
