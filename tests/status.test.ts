import { describe, it, expect } from "vitest";
import { renderStatusReport, type StatusReport } from "../src/cli/status.js";

const NOW = 1_000_000_000_000;

function baseReport(): StatusReport {
  return {
    version: "1.2.3",
    daemon: { pid: 4321, uptimeMs: 2.5 * 3_600_000, autostart: false },
    configIssues: [],
    channels: [
      { name: "telegram", configured: true },
      { name: "imessage", configured: false },
    ],
    sessions: [
      { key: "dm:alice", contextPct: 34, queries: 120, costUsd: 1.2345 },
      { key: "telegram:-100123", contextPct: 12, queries: 8, costUsd: 0.021 },
    ],
    cron: {
      total: 3,
      enabled: 2,
      failing: 1,
      upcoming: [
        { name: "water reminder", nextRunAt: NOW + 45 * 60_000 },
        { name: "morning briefing", nextRunAt: NOW + 16 * 3_600_000 },
      ],
    },
  };
}

describe("renderStatusReport", () => {
  it("renders an unreadable cron store as unreadable, never as none", () => {
    const r = baseReport();
    r.cron = { unreadable: "/home/x/.tomo/data/cron/jobs.json", total: 0, enabled: 0, failing: 0, upcoming: [] };
    const out = renderStatusReport(r, NOW);
    expect(out).toContain("Scheduled tasks: store unreadable (/home/x/.tomo/data/cron/jobs.json)");
    expect(out).not.toContain("Scheduled tasks: none");
    // The rest of the report still renders — that is the point of degrading.
    expect(out).toContain("Tomo v1.2.3 — running");
    expect(out).toContain("Sessions (2 active):");
  });


  it("flags a stale LaunchAgent with each difference and the reinstall command", () => {
    const r = baseReport();
    r.daemon = { ...r.daemon, autostart: true };
    r.autostartDrift = {
      plistPath: "/Users/me/Library/LaunchAgents/ai.tomo.plist",
      differences: ["ExitTimeOut: missing, expected 60"],
      reinstallCommand: "tomo autostart reinstall",
    };
    const out = renderStatusReport(r, NOW);
    expect(out).toContain("Autostart: the installed LaunchAgent is out of date (/Users/me/Library/LaunchAgents/ai.tomo.plist)");
    expect(out).toContain("≠ ExitTimeOut: missing, expected 60");
    expect(out).toContain("`tomo autostart reinstall`");
    expect(renderStatusReport(baseReport(), NOW)).not.toContain("out of date");
  });

  it("renders a running daemon with uptime", () => {
    const out = renderStatusReport(baseReport(), NOW);
    expect(out).toContain("Tomo v1.2.3 — running (PID 4321, up 2h 30m)");
    expect(out).not.toContain("[autostart]");
    expect(out).not.toContain("Config:");
  });

  it("renders not-running with autostart note", () => {
    const r = baseReport();
    r.daemon = { pid: null, uptimeMs: null, autostart: true };
    const out = renderStatusReport(r, NOW);
    expect(out).toContain("Tomo v1.2.3 — not running — autostart is enabled");
  });

  it("lists config issues when present", () => {
    const r = baseReport();
    r.configIssues = ["lcm.nudgeAtPct: expected a number (got \"abc\"; using 70)"];
    const out = renderStatusReport(r, NOW);
    expect(out).toContain("Config: 1 issue (daemon will refuse to start)");
    expect(out).toContain("✗ lcm.nudgeAtPct");
  });

  it("renders channels, sessions, and upcoming cron runs", () => {
    const out = renderStatusReport(baseReport(), NOW);
    expect(out).toMatch(/telegram\s+configured/);
    expect(out).toMatch(/imessage\s+not configured/);
    expect(out).toContain("Sessions (2 active):");
    expect(out).toMatch(/dm:alice\s+ctx\s+34% · 120 queries · \$1\.2345/);
    expect(out).toContain("Scheduled tasks (3 — 2 enabled, 1 failing):");
    expect(out).toMatch(/water reminder\s+in 45m/);
    expect(out).toMatch(/morning briefing\s+in 16h/);
  });

  it("truncates long session lists", () => {
    const r = baseReport();
    r.sessions = Array.from({ length: 7 }, (_, i) => ({
      key: `dm:user${i}`,
      contextPct: 10,
      queries: 1,
      costUsd: 0,
    }));
    const out = renderStatusReport(r, NOW);
    expect(out).toContain("Sessions (7 active):");
    expect(out).toContain("…and 2 more");
    expect(out).not.toContain("dm:user6");
  });

  it("handles the empty state", () => {
    const r = baseReport();
    r.sessions = [];
    r.cron = { total: 0, enabled: 0, failing: 0, upcoming: [] };
    const out = renderStatusReport(r, NOW);
    expect(out).toContain("Sessions: none");
    expect(out).toContain("Scheduled tasks: none");
  });

  it("notes when enabled jobs have no upcoming runs", () => {
    const r = baseReport();
    r.cron = { total: 1, enabled: 0, failing: 1, upcoming: [] };
    const out = renderStatusReport(r, NOW);
    expect(out).toContain("no upcoming runs");
  });

  describe("web UI line", () => {
    const record = { state: "backoff" as const, port: null, targetPort: 9465, pid: null, restarts: 4, nextRetryAt: NOW + 120_000,
      lastError: "startup timed out", daemonPid: 4321, updatedAt: NOW };

    it("is absent when the web UI is disabled", () => {
      expect(renderStatusReport(baseReport(), NOW)).not.toContain("web ");
    });

    it("shows a listening port", () => {
      const r = baseReport();
      r.web = { port: 9465, listening: true, record: { ...record, state: "running", port: 9465, restarts: 0, nextRetryAt: null, lastError: null } };
      expect(renderStatusReport(r, NOW)).toContain("  web        listening on 127.0.0.1:9465");
    });

    it("says DOWN with the retry time and the reason while backing off", () => {
      const r = baseReport();
      r.web = { port: 9465, listening: false, record };
      expect(renderStatusReport(r, NOW)).toContain("  web        DOWN — retrying in 2m (4 consecutive failed starts; last: startup timed out)");
    });

    it("does not mistake another process on the port for the web UI", () => {
      const r = baseReport();
      r.web = { port: 9465, listening: true, record: { ...record, lastError: "port in use" } };
      expect(renderStatusReport(r, NOW)).toContain(
        "  web        DOWN — retrying in 2m (4 consecutive failed starts; last: port in use); another process holds port 9465");
    });

    it("says DOWN even without a supervisor record", () => {
      const r = baseReport();
      r.web = { port: 9465, listening: false, record: null };
      expect(renderStatusReport(r, NOW)).toContain("  web        DOWN — nothing listening on port 9465");
    });
  });
});

describe("renderStatusReport: disk", () => {
  it("shows free space, and says what is deferred when it is low", () => {
    const r = baseReport();
    r.disk = { level: "ok", freeBytes: 35.2 * 1024 ** 3, lowFreeGB: 8, criticalFreeGB: 3 };
    expect(renderStatusReport(r, NOW)).toContain("Disk: 35.2 GB free");
    r.disk = { level: "low", freeBytes: 6.1 * 1024 ** 3, lowFreeGB: 8, criticalFreeGB: 3 };
    expect(renderStatusReport(r, NOW)).toContain("Disk: LOW — 6.1 GB free (below 8 GB); backups and archive maintenance are deferred");
    r.disk = { level: "critical", freeBytes: 1 * 1024 ** 3, lowFreeGB: 8, criticalFreeGB: 3 };
    expect(renderStatusReport(r, NOW)).toContain("Disk: CRITICAL — 1.0 GB free (below 3 GB)");
  });
});

describe("renderStatusReport: channel health", () => {
  it("shows a channel that is down, why, and how to fix it", () => {
    const r = baseReport();
    r.channels = [
      { name: "telegram", configured: true, health: { state: "up", since: NOW - 1000 } },
      { name: "imessage", configured: true, health: { state: "down", since: NOW - 1000, problem: { reason: "Full Disk Access is missing.", fix: "Turn it on for Terminal." } } },
    ];
    const out = renderStatusReport(r, NOW);
    expect(out).toMatch(/telegram\s+started/);
    expect(out).toMatch(/imessage\s+DOWN — Full Disk Access is missing\.$/m);
    expect(out).toContain("Fix: Turn it on for Terminal.");
  });

  it("says why the last run ended when nothing is running", () => {
    const r = baseReport();
    r.daemon = { pid: null, uptimeMs: null, autostart: true };
    r.lastExit = {
      state: "failed", at: NOW - 60_000, problem: { reason: "None of the channels could start (see each channel below)." },
      channels: { telegram: { state: "down", since: NOW - 60_000, problem: { reason: "Telegram doesn't accept the bot token.", fix: "Copy it again." } } },
    };
    const out = renderStatusReport(r, NOW);
    expect(out).toMatch(/Last start failed .*: None of the channels could start/);
    expect(out).toContain("✗ telegram — Telegram doesn't accept the bot token.");
    expect(out).toContain("Fix: Copy it again.");
    expect(out).not.toContain("won't retry");
    r.lastExit.waitingForFix = true;
    expect(renderStatusReport(r, NOW)).toContain("Autostart won't retry this on its own: fix it, then run `tomo restart`.");
  });
});

describe("renderStatusReport: a run that did not stop cleanly", () => {
  it("says the running Tomo was restarted after a crash, and why", () => {
    const r = baseReport();
    r.previousExit = { state: "crashed", pid: 7, at: NOW - 5 * 60_000, problem: { reason: "out of memory" } };
    expect(renderStatusReport(r, NOW)).toMatch(/running \(PID 4321.*\nRestarted after the last run crashed 5m ago: out of memory/);
  });

  it("says a run was killed, with no time its report cannot vouch for", () => {
    const r = baseReport();
    r.previousExit = { state: "vanished", pid: 7, at: NOW - 3 * 86_400_000 };
    expect(renderStatusReport(r, NOW)).toContain("Restarted after the last run ended without a clean stop (killed, or the Mac lost power)\n");
    r.daemon = { pid: null, uptimeMs: null, autostart: false };
    delete r.previousExit;
    r.lastExit = { state: "vanished", at: NOW - 3 * 86_400_000, channels: {} };
    expect(renderStatusReport(r, NOW)).toContain("Last run ended without a clean stop (killed, or the Mac lost power)\n");
  });
});

describe("renderStatusReport: iMessage account checks", () => {
  it("warns when this Mac receives at the owner's own address, and counts ignored echoes", () => {
    const r = baseReport();
    r.imessageChecks = {
      ownerAddressOnThisMac: { address: "+15550001111", lastSeenAt: NOW - 3_600_000 },
      echoesIgnored: { count: 2, lastAt: NOW - 60_000 },
      updatedAt: NOW,
    };
    const out = renderStatusReport(r, NOW);
    expect(out).toContain("this Mac received a message at your own address +15550001111");
    expect(out).toContain("https://github.com/shuaiyuan17/tomo/blob/main/docs/imessage-setup.md");
    expect(out).toContain("ignored 2 messages sent to your own address on this Mac");
  });

  it("says nothing when all is well", () => {
    expect(renderStatusReport(baseReport(), NOW)).not.toContain("iMessage:");
  });
});

describe("tomo status: MCP variables the daemon did not have", () => {
  it("lists them from the running daemon's report", () => {
    const out = renderStatusReport({ ...baseReport(), mcpMissingEnv: { github: ["GITHUB_TOKEN"] } }, NOW);
    expect(out).toContain("! github: GITHUB_TOKEN");
    expect(renderStatusReport(baseReport(), NOW)).not.toContain("environment variables");
  });
});

describe("renderStatusReport: whole reports, as before", () => {
  const problem = (reason: string, fix?: string) => ({ code: "x", reason, ...(fix ? { fix } : {}) }) as never;
  const CASES: Array<[string, (r: StatusReport) => void]> = [
    ["running, as is", () => {}],
    ["running, no uptime, autostart, restarted after a crash", (r) => {
      r.daemon = { pid: 9, uptimeMs: null, autostart: true };
      r.previousExit = { state: "crashed", at: NOW - 60_000, problem: problem("boom") } as never;
    }],
    ["stopped, autostart, failed start with a fix and channels down", (r) => {
      r.daemon = { pid: null, uptimeMs: null, autostart: true };
      r.lastExit = { state: "failed", at: NOW - 5_000, problem: problem("bad token", "set a new one"), waitingForFix: true,
        channels: { telegram: { state: "down", problem: problem("401", "check the token") } as never, imessage: { state: "up" } as never } };
    }],
    ["stopped, vanished, no fix", (r) => {
      r.daemon = { pid: null, uptimeMs: null, autostart: false };
      r.lastExit = { state: "vanished", at: NOW - 5_000, channels: {} };
    }],
    ["config issues, one", (r) => { r.configIssues = ["a is wrong"]; }],
    ["config issues, two", (r) => { r.configIssues = ["a is wrong", "b is wrong"]; }],
    ["channel states", (r) => {
      r.channels = [
        { name: "telegram", configured: true, health: { state: "up" } as never },
        { name: "imessage", configured: true, health: { state: "starting" } as never },
        { name: "other", configured: true, health: { state: "down", problem: problem("gone") } as never },
        { name: "fixme", configured: true, health: { state: "down", problem: problem("gone", "do this") } as never },
        { name: "unused", configured: false, health: { state: "up" } as never },
      ];
    }],
    ["disk ok", (r) => { r.disk = { level: "ok", freeBytes: 50 * 2 ** 30, lowFreeGB: 10, criticalFreeGB: 2 }; }],
    ["disk low", (r) => { r.disk = { level: "low", freeBytes: 5 * 2 ** 30, lowFreeGB: 10, criticalFreeGB: 2 }; }],
    ["disk critical", (r) => { r.disk = { level: "critical", freeBytes: 2 ** 30, lowFreeGB: 10, criticalFreeGB: 2 }; }],
    ["no sessions, no cron", (r) => { r.sessions = []; r.cron = { total: 0, enabled: 0, failing: 0, upcoming: [] }; }],
    ["many sessions, many upcoming, none failing", (r) => {
      r.sessions = Array.from({ length: 7 }, (_, i) => ({ key: `dm:p${i}`, contextPct: i, queries: i, costUsd: i / 3 }));
      r.cron = { total: 5, enabled: 5, failing: 0, upcoming: Array.from({ length: 5 }, (_, i) => ({ name: `job${i}`, nextRunAt: NOW + (i + 1) * 60_000 })) };
    }],
    ["cron with no upcoming runs", (r) => { r.cron = { total: 1, enabled: 0, failing: 0, upcoming: [] }; }],
  ];
  it.each(CASES)("%s", (_name, change) => {
    const r = baseReport();
    change(r);
    expect(renderStatusReport(r, NOW)).toMatchSnapshot();
  });
});
