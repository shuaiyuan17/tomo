import type { WebUsage, WebUsageWindow } from "../../src/web/protocol.js";
import { i18n } from "./i18n/index.js";
import { formatRelative, formatUnit, formatUnitPair } from "./i18n/format.js";

// i18n-dynamic: common:usage.state.*

/** After the server's cache expires (it refreshes on that request). */
export const USAGE_MARGIN_MS = 5_000;
/** After a request to Tomo got no answer at all. */
export const USAGE_RETRY_MS = 60_000;
/** No zero-delay loops. */
export const USAGE_MIN_GAP_MS = 5_000;

/** Onto the browser's clock (`serverNow` was `receivedAt`), so a skewed browser clock shifts no time. */
export function localizeUsage(usage: WebUsage, receivedAt: number): WebUsage {
  const shift = receivedAt - usage.serverNow;
  const at = (t: number) => t + shift;
  const localWindow = (w: WebUsageWindow) => ({ ...w, resetsAt: w.resetsAt === null ? null : at(w.resetsAt) });
  return { ...usage, fetchedAt: at(usage.fetchedAt), updatedAt: usage.updatedAt === null ? null : at(usage.updatedAt),
    nextRefreshAt: at(usage.nextRefreshAt), expiresAt: at(usage.expiresAt), serverNow: receivedAt,
    ...(usage.profiles ? { profiles: usage.profiles.map((p) => ({ ...p, observedAt: p.observedAt === undefined ? undefined : at(p.observedAt), windows: p.windows.map(localWindow) })) } : {}),
    windows: usage.windows.map(localWindow) };
}

export interface UsageSchedule {
  usage?: WebUsage;
  failed: boolean;
  lastAttemptAt: number;
}
/** At the server cache's expiry plus a margin (also for a failed read or a 429: sooner gets the same answer), else USAGE_RETRY_MS. */
export function nextUsageDelay(schedule: UsageSchedule, now: number): number {
  const due = schedule.failed || !schedule.usage ? schedule.lastAttemptAt + USAGE_RETRY_MS : schedule.usage.expiresAt + USAGE_MARGIN_MS;
  return Math.max(0, due - now, schedule.lastAttemptAt + USAGE_MIN_GAP_MS - now);
}

const USAGE_WARN_PERCENT = 80;

export function isWarn(window: WebUsageWindow): boolean {
  return window.elevated || (window.percent !== null && window.percent >= USAGE_WARN_PERCENT);
}

export function formatSpan(ms: number): string {
  if (ms <= 0) return i18n.t("common:usage.now");
  if (ms <= 60_000) return formatUnit(1, "minute");
  const minutes = Math.floor(ms / 60_000), days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60);
  if (days) return formatUnitPair(formatUnit(days, "day"), formatUnit(hours, "hour"));
  if (hours) return formatUnitPair(formatUnit(hours, "hour"), formatUnit(minutes % 60, "minute"));
  return formatUnit(minutes, "minute");
}
export function resetLabel(window: WebUsageWindow, now: number, inline = false): string | undefined {
  if (window.resetsAt === null) return undefined;
  const ms = window.resetsAt - now;
  if (inline) return ms <= 0 ? i18n.t("common:usage.resettingNowInline") : i18n.t("common:usage.resetsInInline", { span: formatSpan(ms) });
  return ms <= 0 ? i18n.t("common:usage.resettingNow") : i18n.t("common:usage.resetsIn", { span: formatSpan(ms) });
}
/** "3d 9h left": the sidebar's short form of {@link resetLabel}. */
export function leftLabel(window: WebUsageWindow, now: number): string | undefined {
  if (window.resetsAt === null) return undefined;
  const ms = window.resetsAt - now;
  return ms <= 0 ? i18n.t("common:usage.resettingNowInline") : i18n.t("common:usage.left", { span: formatSpan(ms) });
}
const WINDOW_MS = { session: 5 * 3_600_000, weekly: 7 * 86_400_000 } as const;
/** How much of the window's own time has gone, 0 to 100; undefined when it cannot be told. */
export function elapsedPercent(window: WebUsageWindow, now: number): number | undefined {
  const span = window.group === "session" || window.group === "weekly" ? WINDOW_MS[window.group] : undefined;
  if (!span || window.resetsAt === null) return undefined;
  const left = window.resetsAt - now;
  return left <= 0 || left > span ? undefined : (1 - left / span) * 100;
}
/** Before this much of the week has gone, a busy first day says nothing about the rest. */
const PACE_MIN_MS = 86_400_000;
/** Closer to the reset than this is a tie (percentages come rounded). */
const PACE_MARGIN_MS = 3_600_000;
/**
 * How long until the week is used up at the pace so far, only when that is
 * before it resets. `readAt`: when the percentage was read.
 */
export function runsOutIn(window: WebUsageWindow, readAt: number, now: number): number | undefined {
  const { percent, resetsAt } = window;
  if (window.group !== "weekly" || percent === null || percent <= 0 || percent >= 100 || resetsAt === null) return undefined;
  const gone = readAt - (resetsAt - WINDOW_MS.weekly);
  if (gone < PACE_MIN_MS || resetsAt <= now) return undefined;
  const outAt = readAt + (100 - percent) * gone / percent;
  return outAt > now && outAt <= resetsAt - PACE_MARGIN_MS ? outAt - now : undefined;
}
/** An estimate, so coarser than {@link formatSpan}: whole hours up to two days. */
export function paceLabel(ms: number): string {
  return ms >= 3_600_000 && ms < 48 * 3_600_000 ? formatUnit(Math.round(ms / 3_600_000), "hour") : formatSpan(ms);
}
export function updatedLabel(updatedAt: number | null, now: number): string {
  if (updatedAt === null) return i18n.t("common:usage.notUpdated");
  const ms = Math.max(0, now - updatedAt);
  if (ms < 60_000) return i18n.t("common:usage.updatedJustNow");
  // Whole minutes below an hour, whole hours above.
  const rounded = ms < 3_600_000 ? Math.floor(ms / 60_000) * 60_000 : Math.floor(ms / 3_600_000) * 3_600_000;
  return i18n.t("common:usage.updated", { when: formatRelative(-rounded, "narrow") });
}

/** Undefined for a per-model or unknown limit. */
export function windowForLimit(limit: string | undefined, main: readonly WebUsageWindow[]): WebUsageWindow | undefined {
  const group = limit === "five_hour" ? "session" : limit === "seven_day" || limit === "seven_day_overage_included" ? "weekly" : undefined;
  return group ? main.find((w) => !w.scoped && w.group === group && w.percent !== null) : undefined;
}

/** Main rows (5-hour, 7-day) and per-model rows (shown folded). */
export function splitWindows(windows: WebUsageWindow[]): { main: WebUsageWindow[]; scoped: WebUsageWindow[] } {
  return { main: windows.filter((w) => !w.scoped), scoped: windows.filter((w) => w.scoped) };
}

export function windowTitle(window: WebUsageWindow): string {
  if (!window.scoped && window.group === "session") return i18n.t("common:usage.fiveHour");
  if (!window.scoped && window.group === "weekly") return i18n.t("common:usage.sevenDay");
  // A scoped window is named by what it is scoped to (model and surface are names, not copy).
  const scope = [window.model, window.surface].filter(Boolean).join(" · ");
  if (window.kind === "weekly_scoped" && scope) return scope;
  if (window.kind === "session" && scope) return i18n.t("common:usage.scoped", { window: i18n.t("common:usage.fiveHour"), scope });
  // An older daemon, or a kind this page does not know: the daemon's own label.
  return window.label.replace(/^Weekly · /, "");
}

const MESSAGES = {
  empty: "common:usage.state.empty",
  no_token: "common:usage.state.no_token",
  credentials_unreadable: "common:usage.state.credentials_unreadable",
  token_expired: "common:usage.state.token_expired",
  refresh_pending: "common:usage.state.refresh_pending",
  unauthorized: "common:usage.state.unauthorized",
  network: "common:usage.state.network",
  timeout: "common:usage.state.timeout",
  http_error: "common:usage.state.http_error",
  bad_response: "common:usage.state.bad_response",
  unavailable: "common:usage.state.unavailable",
} as const satisfies Record<Exclude<WebUsage["state"], "ok" | "api_key">, string>;
/** Why there are no numbers. None with an API key: it has no plan to show. */
export function usageNotice(usage: WebUsage): string | undefined {
  return usage.state === "ok" || usage.state === "api_key" ? undefined : i18n.t(MESSAGES[usage.state]);
}

/** One request at a time; only the latest one's answer counts. */
export class RequestGate {
  private busy = false;
  private latest = 0;
  begin(): number | null { if (this.busy) return null; this.busy = true; return ++this.latest; }
  supersede(): void { this.latest++; this.busy = false; }
  current(ticket: number): boolean { return ticket === this.latest; }
  end(): void { this.busy = false; }
}

export function planName(plan: string): string { return plan.charAt(0).toUpperCase() + plan.slice(1); }
