import { formatLocale, joinText, ownerT, type OwnerText } from "../i18n/index.js";
import type { QuotaGateReading } from "../usage/limits-log.js";
import type { WebUsageProfile } from "../web/protocol.js";
import type { SubscriptionProfileMonitor } from "./subscription-profiles.js";
import { formatReset } from "./usage-format.js";

type Monitor = Pick<SubscriptionProfileMonitor, "rows" | "select">;

/** Only account labels and observations cross the daemon boundary, never the CLI configuration directory. */
export function profileUsageViews(monitor: Monitor): WebUsageProfile[] {
  const selected = monitor.select();
  return monitor.rows().map(({ profile, state, observedAt, fiveHour, weekly }) => ({
    name: profile.name, selected: selected?.configDir === profile.configDir, state, observedAt,
    windows: [
      { id: "five_hour", label: "Session (5h)", group: "session" as const, usage: fiveHour },
      { id: "seven_day", label: "Weekly (all)", group: "weekly" as const, usage: weekly },
    ].map(({ id, label, group, usage }) => ({
      id, label, group, scoped: false, percent: usage?.percent ?? null, resetsAt: usage?.resetsAt ?? null,
      active: false, elevated: (usage?.percent ?? 0) >= 100,
    })),
  }));
}

/** The gate follows the selected account. If all are full, use the first account expected to become available. */
export function profileQuotaReading(monitor: Monitor): QuotaGateReading | undefined {
  const views = profileUsageViews(monitor);
  const selected = views.find((p) => p.selected);
  if (selected) {
    const fullest = selected.windows.reduce((a, b) => (a.percent ?? -1) >= (b.percent ?? -1) ? a : b);
    if (fullest.percent !== null) return {
      window: fullest.group === "weekly" ? "weekly" : "five_hour",
      percent: fullest.percent, resetsAt: fullest.resetsAt ?? undefined,
    };
  }
  if (views.length === 0 || !views.every((p) => p.state === "exhausted")) return undefined;
  // Both exhausted windows must reset before that profile can be selected again.
  const recoveries = views.map((p) => p.windows.filter((w) => w.percent !== null && w.percent >= 100)
    .sort((a, b) => (b.resetsAt ?? Infinity) - (a.resetsAt ?? Infinity))[0]);
  const first = recoveries.filter((w) => w !== undefined)
    .sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity))[0];
  return first ? { window: first.group === "weekly" ? "weekly" : "five_hour", percent: first.percent!, resetsAt: first.resetsAt ?? undefined } : undefined;
}

export function profileUsageReport(monitor: Monitor, gateway: boolean): OwnerText {
  const locale = formatLocale();
  const t = ownerT("usage", locale);
  const now = Date.now();
  const blocks = profileUsageViews(monitor).map((p) => {
    const name = { name: p.name };
    const title = p.selected ? t("profiles.selected", name) : p.state === "available" ? t("profiles.available", name)
      : p.state === "exhausted" ? t("profiles.exhausted", name) : t("profiles.unknown", name);
    const lines = p.windows.map((w) => {
      const label = w.group === "weekly" ? t("window.weekly") : t("window.session");
      const percent = w.percent === null ? t("noPercent") : new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 }).format(w.percent / 100);
      const reset = w.resetsAt === null ? null : formatReset(new Date(w.resetsAt).toISOString(), now, locale);
      return reset ? t("windowLineReset", { label, percent, ...reset }) : t("windowLine", { label, percent });
    });
    return joinText([title, ...lines]);
  });
  if (gateway) blocks.push(t("gateway"));
  return joinText(blocks, "\n\n");
}
