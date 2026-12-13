import { describe, expect, it } from "vitest";
import { providerUsageReport } from "../src/agent/provider-usage-report.js";
import type { ProviderQuota } from "../src/agent/provider-quotas.js";

const now = Date.parse("2026-05-02T19:00:00Z");
const rows = (): ProviderQuota[] => [
  { provider: "claude", state: "exhausted", windows: [{ kind: "five_hour", percent: 24 }, { kind: "weekly", percent: 100, resetsAt: now + 300_000 }] },
  { provider: "codex", state: "available", windows: [{ kind: "five_hour", percent: 5 }, { kind: "weekly", percent: 60 }] },
];

describe("the private /usage provider report", () => {
  it("identifies the selected CLI and reports each CLI's own percentages and reset", () => {
    const report = providerUsageReport({ select: () => "codex", rows }, now, "en");
    expect(report).toMatch(/Claude Code · limit reached[\s\S]*24% used[\s\S]*100% used[\s\S]*5m[\s\S]*Codex CLI · next private message[\s\S]*5%[\s\S]*60%/);
  });

  it("shows both Claude logins and Codex with their own windows and only one next private message", () => {
    const profiles = [
      { name: "Primary", selected: false, state: "exhausted" as const, configDir: "/private/primary",
        windows: [{ kind: "five_hour" as const, percent: 100 }, { kind: "weekly" as const, percent: 31 }] },
      { name: "Backup", selected: true, state: "available" as const, configDir: "/private/backup",
        windows: [{ kind: "five_hour" as const, percent: 14 }, { kind: "weekly" as const, percent: 72 }] },
    ];
    const report = providerUsageReport({
      select: () => "codex",
      rows: () => [{ provider: "claude", state: "available", windows: profiles[1].windows, profiles }, rows()[1]],
    }, now, "en");
    expect(report).toContain("Claude Code · available");
    expect(report).toMatch(/Primary · limit reached\nSession \(5h\): 100% used\nWeekly \(7d\): 31% used/);
    expect(report).toMatch(/Backup · selected for Claude\nSession \(5h\): 14% used\nWeekly \(7d\): 72% used/);
    expect(report).toMatch(/Codex CLI · next private message\nSession \(5h\): 5% used\nWeekly \(7d\): 60% used/);
    expect(report.match(/next private message/g)).toHaveLength(1);
    expect(report.match(/14% used/g)).toHaveLength(1);
    expect(report).not.toContain("/private/");
  });

  it("shows an unreadable allowance and no selection in the owner's language", () => {
    const report = providerUsageReport({
      select: () => undefined, rows: () => [{ provider: "claude", state: "unknown", windows: [] }, rows()[1]],
    }, now, "zh-Hans");
    expect(report).toContain("下一条私聊暂未选定订阅");
    expect(report).toContain("Claude Code · 用量未知");
    expect(report).toContain("Codex CLI · 可用");
    expect(report).toContain("每周（7 天）： 无数据");
    expect(report).not.toContain("已用 0%");
  });
});
