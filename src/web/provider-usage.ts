import type { ProviderQuota, ProviderQuotaMonitor } from "../agent/provider-quotas.js";
import type { WebUsage, WebUsageWindow } from "./protocol.js";
import { USAGE_REFRESH_MIN_MS } from "./usage.js";

type Monitor = Pick<ProviderQuotaMonitor, "refresh" | "forTurn" | "select" | "rows">;

/** The private web card uses the same observed accounts and selection as the next owner turn. */
export function providerWebUsage(monitor: Monitor, now: () => number = Date.now): (refresh: boolean) => Promise<WebUsage> {
  let nextRefreshAt = 0;
  return async (refresh) => {
    const fetchedAt = now();
    if (refresh && fetchedAt >= nextRefreshAt) {
      nextRefreshAt = fetchedAt + USAGE_REFRESH_MIN_MS;
      await monitor.refresh();
    } else {
      await monitor.forTurn();
      if (!nextRefreshAt) nextRefreshAt = fetchedAt + USAGE_REFRESH_MIN_MS;
    }
    const selected = monitor.select();
    const rows = monitor.rows();
    const windows: WebUsageWindow[] = [];
    const accounts: NonNullable<WebUsage["providerAccounts"]> = [];
    for (const row of rows) {
      const add = (state: ProviderQuota["state"], readings: ProviderQuota["windows"], name?: string, selectedForClaude = false) => {
        const windowIds = (["five_hour", "weekly"] as const).map((kind) => {
          const id = row.provider + "-" + accounts.length + "-" + kind;
          const value = readings.find((w) => w.kind === kind);
          windows.push({ id, label: kind === "five_hour" ? "5-hour" : "7-day", group: kind === "five_hour" ? "session" : "weekly",
            scoped: false, percent: value?.percent ?? null, resetsAt: value?.resetsAt ?? null, active: false, elevated: false });
          return id;
        });
        accounts.push({ provider: row.provider, name, state, next: selected === row.provider && (name === undefined || selectedForClaude), selectedForClaude, windowIds });
      };
      if (row.provider === "claude" && row.profiles?.length) {
        for (const profile of row.profiles) add(profile.state, profile.windows, profile.name, profile.selected);
      } else add(row.state, row.windows);
    }
    const observed = rows.flatMap((row) => row.observedAt === undefined ? [] : [row.observedAt]);
    const serverNow = now();
    return { state: "ok", providerAccounts: accounts, windows, fetchedAt, updatedAt: observed.length ? Math.max(...observed) : null,
      nextRefreshAt, expiresAt: serverNow + 5 * 60_000, serverNow };
  };
}
