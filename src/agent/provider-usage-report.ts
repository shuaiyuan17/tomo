import { formatLocale, joinText, ownerT, type Locale, type OwnerText } from "../i18n/index.js";
import type { ProviderQuota, ProviderQuotaMonitor } from "./provider-quotas.js";
import { formatReset } from "./usage-format.js";

type Monitor = Pick<ProviderQuotaMonitor, "rows" | "select">;

/** Only the owner's admitted /usage command may show cross-provider quotas. */
export function providerUsageReport(monitor: Monitor, now = Date.now(), locale: Locale | undefined = formatLocale()): OwnerText {
  const t = ownerT("usage", locale);
  const selected = monitor.select();
  const percentFormat = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const status = (name: string, state: ProviderQuota["state"]) => {
    if (state === "available") return t("providers.available", { name });
    if (state === "exhausted") return t("providers.exhausted", { name });
    return t("providers.unknown", { name });
  };
  const windows = (readings: ProviderQuota["windows"]) =>
    (["five_hour", "weekly"] as const).map((kind) => {
      const label = kind === "five_hour" ? t("window.session") : t("window.weekly");
      const window = readings.find((item) => item.kind === kind);
      if (!window) return t("windowLine", { label, percent: t("noPercent") });
      const percent = t("providers.used", { percent: percentFormat.format(window.percent / 100) });
      const resetsAt = window.resetsAt === undefined ? null : new Date(window.resetsAt).toJSON();
      if (!resetsAt) return t("windowLine", { label, percent });
      const reset = formatReset(resetsAt, now, locale);
      return t("windowLineReset", { label, percent, ...reset });
    });
  const blocks = monitor.rows().map((row) => {
    const name = row.provider === "codex" ? "Codex CLI" : "Claude Code";
    const heading = selected === row.provider ? t("providers.selected", { name }) : status(name, row.state);
    if (row.provider === "claude" && row.profiles?.length) {
      const accounts = row.profiles.map((profile) => {
        const label = profile.selected ? t("providers.selectedClaude", { name: profile.name }) : status(profile.name, profile.state);
        return joinText([label, ...windows(profile.windows)]);
      });
      return joinText([heading, ...accounts], "\n\n");
    }
    return joinText([heading, ...windows(row.windows)]);
  });
  if (!selected) blocks.unshift(t("providers.none"));
  return joinText(blocks, "\n\n");
}
