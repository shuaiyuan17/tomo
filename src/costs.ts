import { joinText, ownerLocale, ownerT, type Locale, type OwnerText } from "./i18n/index.js";
import { defaultRuntimePaths } from "./runtime-paths.js";
import { usageDataDir } from "./usage/dir.js";
import { LedgerReader } from "./usage/ledger-reader.js";
import { ledgerFileName, readLedgerStarted } from "./usage/ledger.js";

export interface CostEntry {
  time: number;
  session: string;
  cost: number;
  /** A cloud task's spend, billed to the API key: shown apart, never in an estimate's total. */
  cloud?: true;
}

export type CostRange = "day" | "week" | "month" | "total";

export const DEFAULT_USAGE_DIR = usageDataDir(defaultRuntimePaths.tomoHome);

const DAY_MS = 24 * 60 * 60 * 1000;

/** One reader per ledger directory, so repeat calls read only rows appended since (see LedgerReader). */
const readers = new Map<string, LedgerReader>();
function readerFor(dir: string): LedgerReader {
  let reader = readers.get(dir);
  if (!reader) { reader = new LedgerReader(dir); readers.set(dir, reader); }
  return reader;
}

/**
 * Per-turn costs from the usage ledger (`data/usage/YYYY-MM.ndjson`, plus the
 * `backfill.ndjson` history from before it started), oldest first.
 *
 * This used to parse "Run completed" lines out of the daemon log: a
 * synchronous read of the whole of `tomo.log` (hundreds of MB, and growing
 * toward V8's string limit) on the daemon's event loop for every `/cost` and
 * every `tomo watch` attach. The ledger is the record of cost anyway; only
 * the month files that can hold rows at or after `since` are read, through a
 * cached reader that reads each file once and then only what was appended.
 */
export function readCostEntries(opts: { usageDir?: string; since?: number } = {}): CostEntry[] {
  const dir = opts.usageDir ?? DEFAULT_USAGE_DIR;
  const since = opts.since ?? 0;
  const reader = readerFor(dir);
  // A month file is named by the writer's local month; a day of slack covers a zone change.
  const firstMonth = since > 0 ? ledgerFileName(since - DAY_MS) : "";
  const files = reader.files().filter((f) => f >= firstMonth);
  const groups = reader.rows(files);
  const startedAt = readLedgerStarted(dir);
  if (startedAt !== undefined && since < startedAt) groups.unshift(reader.backfillRows());
  const entries: CostEntry[] = [];
  for (const rows of groups) {
    for (const row of rows) {
      if (row.ts < since) continue;
      entries.push({ time: row.ts, session: row.sessionKey || "unknown", cost: row.costUsd, ...(row.cloud ? { cloud: true as const } : {}) });
    }
  }
  return entries.sort((a, b) => a.time - b.time);
}

/** The earliest time a range covers (see filterCostEntriesByRange). */
export function costRangeStart(range: CostRange, now = Date.now()): number {
  switch (range) {
    case "day": return now - DAY_MS;
    case "week": return now - 7 * DAY_MS;
    case "month": return now - 30 * DAY_MS;
    default: return 0;
  }
}

export function filterCostEntriesByRange(
  entries: CostEntry[],
  range: CostRange,
  now = Date.now(),
): CostEntry[] {
  const cutoff = costRangeStart(range, now);
  return entries.filter((e) => e.time >= cutoff);
}

export function formatCost(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

export function buildCostSummary(all: CostEntry[]): string {
  if (all.length === 0) return "  No usage data.";
  const entries = all.filter((e) => !e.cloud);
  const cloud = all.filter((e) => e.cloud);
  const cloudLine = `  Cloud tasks (billed to the API key): ${formatCost(totalCostFor(cloud))}`;
  if (entries.length === 0) return cloudLine;

  const totalCost = totalCostFor(entries);
  const avgCost = totalCost / entries.length;

  const bySession = new Map<string, { cost: number; count: number }>();
  for (const e of entries) {
    const s = bySession.get(e.session) ?? { cost: 0, count: 0 };
    s.cost += e.cost;
    s.count++;
    bySession.set(e.session, s);
  }

  const lines: string[] = [
    `  Total cost:         ${formatCost(totalCost)}`,
    `  Total messages:     ${entries.length}`,
    `  Avg per message:    ${formatCost(avgCost)}`,
    "",
  ];

  const sorted = [...bySession.entries()].sort((a, b) => b[1].cost - a[1].cost);
  for (const [session, stats] of sorted) {
    const avg = stats.count > 0 ? formatCost(stats.cost / stats.count) : "$0.00";
    lines.push(`  ${session.padEnd(24)} ${formatCost(stats.cost).padStart(10)}  (${stats.count} msgs, ${avg}/msg)`);
  }

  if (cloud.length > 0) lines.push("", cloudLine);
  return lines.join("\n");
}

/** `wholeInstall`: add what every session and task came to, and what the cloud tasks cost. Only for the owner. */
export function buildSessionCostReport(
  sessionKey: string,
  opts: { usageDir?: string; entries?: CostEntry[]; now?: number; locale?: Locale; wholeInstall?: boolean } = {},
): OwnerText {
  const t = ownerT("cost", opts.locale ?? ownerLocale());
  const now = opts.now ?? Date.now();
  const allEntries = opts.entries ?? readCostEntries({ usageDir: opts.usageDir, since: costRangeStart("month", now) });
  const sessionEntries = allEntries.filter((e) => e.session === sessionKey && !e.cloud);
  const ranges: Array<{ label: OwnerText; range: CostRange }> = [
    { label: t("range.day"), range: "day" },
    { label: t("range.week"), range: "week" },
    { label: t("range.month"), range: "month" },
  ];

  const lines = [t("title", { session: sessionKey })];
  for (const { label, range } of ranges) {
    const entries = filterCostEntriesByRange(sessionEntries, range, now);
    const total = totalCostFor(entries);
    const count = entries.length;
    lines.push(count > 0
      ? t("lineAvg", { range: label, total: formatCost(total), count, avg: formatCost(total / count) })
      : t("line", { range: label, total: formatCost(total), count }));
  }

  if (opts.wholeInstall) {
    const totals = (of: CostEntry[]) => {
      const total = (range: CostRange) => `$${totalCostFor(filterCostEntriesByRange(of, range, now)).toFixed(2)}`;
      return { day: total("day"), week: total("week"), month: total("month") };
    };
    const everything = allEntries.filter((e) => !e.cloud);
    // Alone in the ledger, this session is everything: the same figures twice say nothing.
    if (everything.length > sessionEntries.length) lines.push(t("everything", totals(everything)));
    const cloud = allEntries.filter((e) => e.cloud);
    if (totalCostFor(cloud) > 0) lines.push(t("cloud", totals(cloud)));
  }

  return joinText(lines);
}

function totalCostFor(entries: CostEntry[]): number {
  return entries.reduce((sum, e) => sum + e.cost, 0);
}
