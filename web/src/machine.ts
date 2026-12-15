import type { WebMachine, WebMachineProcess, WebMachineVolume } from "../../src/web/protocol.js";
import { formatNumber, formatUnit, formatUnitPair } from "./i18n/format.js";

/** The Machine page's figures: pure, so the page only lays them out. */

/** From here on a figure is worth a mark: the CPU is saturated, a disk is about to fill up. */
export const BUSY_PERCENT = 90;
export const FULL_PERCENT = 90;
/** Rows shown of the busiest processes. */
export const SHOWN_PROCESSES = 10;

/** 0–100 → "37%"; a small one keeps a decimal ("0.4%"). */
export function percent(value: number): string {
  return formatNumber(value / 100, { style: "percent", maximumFractionDigits: value > 0 && value < 10 ? 1 : 0 });
}

/**
 * A size with its unit: memory counts in 1024s and a disk in 1000s, as the
 * machine's own tools show each ("16 GB" of memory, "245 GB" of disk).
 */
export function bytes(value: number, base: 1000 | 1024): string {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;
  let power = 0, size = value;
  while (size >= base && power < units.length - 1) { size /= base; power++; }
  // 999.6 MB would round to "1,000 MB".
  if (Math.round(size) >= base && power < units.length - 1) { size /= base; power++; }
  return formatNumber(size, { style: "unit", unit: units[power], unitDisplay: "short", maximumFractionDigits: power >= 3 && size < 100 ? 1 : 0 });
}

/** The two largest units of a span: "15d 23h". */
export function duration(seconds: number): string {
  const minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  if (days) return formatUnitPair(formatUnit(days, "day"), formatUnit(hours % 24, "hour"));
  if (hours) return formatUnitPair(formatUnit(hours, "hour"), formatUnit(minutes % 60, "minute"));
  return formatUnit(minutes, "minute");
}

/** How full a disk is, by what is left for use: space held back from users counts as taken. */
export function volumePercent(volume: WebMachineVolume): number | null {
  const { totalBytes, freeBytes } = volume;
  return totalBytes && freeBytes !== null ? Math.min(100, Math.max(0, (1 - freeBytes / totalBytes) * 100)) : null;
}

export function sortProcesses(processes: readonly WebMachineProcess[], by: "cpu" | "memory"): WebMachineProcess[] {
  return [...processes].sort((a, b) => by === "cpu" ? b.cpuPercent - a.cpuPercent || b.memoryBytes - a.memoryBytes : b.memoryBytes - a.memoryBytes).slice(0, SHOWN_PROCESSES);
}

export interface TracePoint { at: number; value: number }
/** The hour's readings of one figure, with the current one as its end, split where readings are missing (the machine slept, a source failed). */
export function traces(view: WebMachine, figure: "cpuPercent" | "memoryPercent"): TracePoint[][] {
  const now = figure === "cpuPercent" ? view.cpu.percent
    : view.memory.usedBytes !== null && view.memory.totalBytes ? (view.memory.usedBytes / view.memory.totalBytes) * 100 : null;
  const runs: TracePoint[][] = [];
  let run: TracePoint[] = [];
  for (const { at, value } of [...view.history.points.map((point) => ({ at: point.at, value: point[figure] })), { at: view.sampledAt, value: now }]) {
    const last = run.at(-1);
    if (last && (value === null || at - last.at > view.history.stepMs * 2.5)) { runs.push(run); run = []; }
    if (value !== null) run.push({ at, value });
  }
  if (run.length) runs.push(run);
  return runs;
}
