import { IMESSAGE_SETUP_URL } from "../docs-links.js";
import { Command } from "commander";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkAutostartDrift, isAutostartEnabled, type AutostartDrift } from "./service.js";
import { renderAutostartDrift } from "./autostart.js";
import { getDaemonStatus } from "./status-info.js";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { SessionStore } from "../sessions/store.js";
import { CronStore } from "../cron/store.js";
import { readCronJobsSafely } from "./cron-errors.js";
import type { CronJob } from "../cron/types.js";
import { formatDuration, formatRelative } from "../cron/format.js";
import { connect } from "node:net";
import { readWebStatus, type WebStatusRecord } from "../web/status-file.js";
import { diskLevel, formatGiB, freeBytesAt, type DiskLevel } from "../disk-guard.js";
import { readStartupReport, startupReportPath, uncleanExit, type ChannelHealth, type UncleanExit } from "../startup-report.js";
import type { StartupProblem } from "../startup-errors.js";
import { renderChannelHealth, renderMcpMissingEnv } from "./startup-view.js";
import { imessageChecksPath, readImessageChecks, type ImessageChecks } from "../channels/imsg-self-echo.js";
import { describeIgnoredTelegramDms, ignoredDmsPath, readIgnoredDms, recentIgnoredTelegramDms, type IgnoredDm } from "../ignored-dms.js";
import { isOwnerHandle } from "../owner.js";

export interface StatusReport {
  version: string;
  daemon: { pid: number | null; uptimeMs: number | null; autostart: boolean };
  /** Set when the installed LaunchAgent differs from what this build would install. */
  autostartDrift?: AutostartDrift;
  configIssues: readonly string[];
  /** The running daemon's unset MCP variables (`StartupReport.mcpMissingEnv`). */
  mcpMissingEnv?: Record<string, string[]>;
  channels: Array<{ name: string; configured: boolean; health?: ChannelHealth }>;
  /** Why the last run ended, when it did not stop cleanly and nothing is running now. */
  lastExit?: { state: UncleanExit["state"]; at: number; problem?: StartupProblem; channels: Record<string, ChannelHealth>; waitingForFix?: true };
  /** How the run before the running one ended, when it did not stop cleanly. */
  previousExit?: UncleanExit;
  /** What the running iMessage channel noticed about this Mac's account (imsg-self-echo.ts). */
  imessageChecks?: ImessageChecks;
  /** Telegram DMs ignored in the last day from someone who is not the owner. */
  ignoredTelegramDms?: IgnoredDm[];
  /**
   * The web UI. `listening` is a live TCP probe of the port, so it is right
   * even when the supervisor's record is missing or stale; `record` is that
   * record, kept only when the running daemon wrote it. Absent when disabled.
   */
  web?: { port: number; listening: boolean | null; record: WebStatusRecord | null };
  sessions: Array<{ key: string; contextPct: number; queries: number; costUsd: number }>;
  /** Free space on the disk the disk guard watches (config `diskGuard`), read live. Absent when the guard is off or unreadable. */
  disk?: { level: DiskLevel; freeBytes: number; lowFreeGB: number; criticalFreeGB: number };
  cron: {
    total: number;
    enabled: number;
    failing: number;
    upcoming: Array<{ name: string; nextRunAt: number }>;
    /**
     * Set when the cron store could not be read. The counts are then zero
     * because nothing could be counted, which is not a store with no jobs.
     */
    unreadable?: string;
};
}

const MAX_SESSIONS_SHOWN = 5;
const MAX_UPCOMING_SHOWN = 3;

export async function gatherStatus(): Promise<StatusReport> {
  const pkg = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf-8"),
  ) as { version: string };
  const { config, configIssues, imessageConfigured } = await import("../config.js");

  const daemon = getDaemonStatus();

  const store = new SessionStore(defaultRuntimePaths.sessionsDir, 0, defaultRuntimePaths.sdkSessionsDir, { cleanup: false });
  const sessions = store
    .listAllSessions()
    .filter((e) => e.unlinkedAt === null)
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    .map((e) => ({
      key: e.channelKey,
      contextPct: e.stats && e.stats.contextMax > 0
        ? Math.round((e.stats.contextUsed / e.stats.contextMax) * 100)
        : 0,
      queries: e.stats?.totalQueries ?? 0,
      costUsd: e.stats?.totalCostUsd ?? 0,
    }));

  // An unreadable cron store degrades this one section, not the whole report
  // (`tomo status` is what gets run when something is broken), and is never
  // reported as "no scheduled tasks".
  const { jobs, unreadablePath } = readCronJobsSafely(new CronStore());

  let web: StatusReport["web"];
  if (config.web?.enabled) {
    const stored = readWebStatus(config.tomoHome);
    const record = stored && daemon.pid !== null && stored.daemonPid === daemon.pid ? stored : null;
    // The record's port is what the running daemon is serving or retrying;
    // the config may have been edited since it started.
    const port = record?.port ?? record?.targetPort ?? config.web.port;
    web = { port, listening: daemon.pid === null ? null : await probePort(port), record };
  }
  let disk: StatusReport["disk"];
  if (config.diskGuard.enabled) {
    const free = freeBytesAt(config.diskGuard.path ?? config.tomoHome);
    if (free !== null) disk = { level: diskLevel(free, config.diskGuard), freeBytes: free, lowFreeGB: config.diskGuard.lowFreeGB, criticalFreeGB: config.diskGuard.criticalFreeGB };
  }
  const upcoming = jobs
    .filter((j): j is CronJob & { nextRunAt: number } => j.enabled && j.nextRunAt !== null)
    .sort((a, b) => a.nextRunAt - b.nextRunAt)
    .map((j) => ({ name: j.name, nextRunAt: j.nextRunAt }));

  // The running daemon's own account of its channels, or why the last one died.
  const startup = readStartupReport(startupReportPath(config.tomoHome));
  const live = startup && daemon.pid !== null && startup.pid === daemon.pid ? startup : null;
  const ended = daemon.pid === null ? uncleanExit(startup) : null;
  const lastExit: StatusReport["lastExit"] = ended && startup
    ? { state: ended.state, at: ended.at, ...(ended.problem ? { problem: ended.problem } : {}), channels: startup.channels, ...(startup.waitingForFix ? { waitingForFix: true as const } : {}) }
    : undefined;
  const health = (name: string): { health?: ChannelHealth } => {
    const h = live?.channels[name];
    return h ? { health: h } : {};
  };
  const checks = daemon.pid !== null && imessageConfigured(config) ? readImessageChecks(imessageChecksPath(config.tomoHome)) : null;
  const ignoredTelegramDms = config.telegramToken
    ? recentIgnoredTelegramDms(readIgnoredDms(ignoredDmsPath(config.tomoHome)), Date.now()).filter((e) => !isOwnerHandle(config.owner, "telegram", e.id))
    : [];

  // A failed comparison must not take the rest of the report down with it.
  let autostartDrift: AutostartDrift | null = null;
  try { autostartDrift = checkAutostartDrift(); } catch { /* reported nowhere else either */ }
  return {
    version: pkg.version,
    daemon: { ...daemon, autostart: isAutostartEnabled() },
    ...(autostartDrift ? { autostartDrift } : {}),
    configIssues,
    ...(live?.mcpMissingEnv ? { mcpMissingEnv: live.mcpMissingEnv } : {}),
    ...(lastExit ? { lastExit } : {}),
    ...(live?.previousExit ? { previousExit: live.previousExit } : {}),
    channels: [
      { name: "telegram", configured: Boolean(config.telegramToken), ...health("telegram") },
      { name: "imessage", configured: imessageConfigured(config), ...health("imessage") },
    ],
    ...(web ? { web } : {}),
    ...(checks && (checks.ownerAddressOnThisMac || checks.echoesIgnored) ? { imessageChecks: checks } : {}),
    ...(ignoredTelegramDms.length > 0 ? { ignoredTelegramDms } : {}),
    sessions,
    ...(disk ? { disk } : {}),
    cron: {
      ...(unreadablePath ? { unreadable: unreadablePath } : {}),
      total: jobs.length,
      enabled: jobs.filter((j) => j.enabled).length,
      failing: jobs.filter((j) => j.lastStatus === "error").length,
      upcoming,
    },
  };
}

/**
 * The rest of "Last …" / "Restarted after the last …". A run that vanished
 * gets no time: its report was last written when it last changed state,
 * which may be days before it died.
 */
function describeExit(exit: Pick<UncleanExit, "state" | "at" | "problem">, now: number): string {
  if (exit.state === "vanished") return "run ended without a clean stop (killed, or the Mac lost power)";
  const what = exit.state === "failed" ? "start failed" : "run crashed";
  return `${what} ${formatRelative(exit.at, now)}${exit.problem ? `: ${exit.problem.reason}` : ""}`;
}

export function renderStatusReport(r: StatusReport, now = Date.now()): string {
  const lines: string[] = [];

  const autostart = r.daemon.autostart ? " [autostart]" : "";
  if (r.daemon.pid) {
    const uptime = r.daemon.uptimeMs !== null ? `, up ${formatDuration(r.daemon.uptimeMs)}` : "";
    lines.push(`Tomo v${r.version} — running (PID ${r.daemon.pid}${uptime})${autostart}`);
    if (r.previousExit) {
      lines.push(`Restarted after the last ${describeExit(r.previousExit, now)}`);
    }
  } else {
    const note = r.daemon.autostart ? " — autostart is enabled, it will start at next login" : "";
    lines.push(`Tomo v${r.version} — not running${note}`);
    if (r.lastExit) {
      lines.push(`Last ${describeExit(r.lastExit, now)}`);
      if (r.lastExit.problem?.fix) lines.push(`  Fix: ${r.lastExit.problem.fix}`);
      // Only the channels that went wrong.
      const down: Record<string, ChannelHealth> = {};
      for (const [name, h] of Object.entries(r.lastExit.channels)) if (h.state === "down") down[name] = h;
      lines.push(...renderChannelHealth(down));
      if (r.lastExit.waitingForFix) lines.push("Autostart won't retry this on its own: fix it, then run `tomo restart`.");
    }
  }

  if (r.autostartDrift) {
    lines.push("");
    lines.push(...renderAutostartDrift(r.autostartDrift));
  }

  if (r.configIssues.length > 0) {
    lines.push("");
    lines.push(`Config: ${r.configIssues.length} issue${r.configIssues.length === 1 ? "" : "s"} (daemon will refuse to start)`);
    for (const issue of r.configIssues) lines.push(`  ✗ ${issue}`);
  }

  const mcpEnv = renderMcpMissingEnv(r.mcpMissingEnv);
  if (mcpEnv.length > 0) lines.push("", ...mcpEnv);

  lines.push("");
  lines.push("Channels:");
  for (const c of r.channels) {
    const h = c.health;
    if (!c.configured || !h) {
      lines.push(`  ${c.name.padEnd(10)} ${c.configured ? "configured" : "not configured"}`);
    } else if (h.state === "up") {
      lines.push(`  ${c.name.padEnd(10)} started`);
    } else if (h.state === "starting") {
      lines.push(`  ${c.name.padEnd(10)} starting`);
    } else {
      lines.push(`  ${c.name.padEnd(10)} DOWN — ${h.problem.reason}`);
      if (h.problem.fix) lines.push(`  ${"".padEnd(10)} Fix: ${h.problem.fix}`);
    }
  }

  if (r.web) lines.push(`  ${"web".padEnd(10)} ${renderWeb(r.web, now)}`);
  lines.push(...renderImessageChecks(r.imessageChecks, now));
  lines.push(...renderIgnoredTelegramDms(r.ignoredTelegramDms, now));

  if (r.disk) {
    lines.push("");
    const free = formatGiB(r.disk.freeBytes);
    if (r.disk.level === "ok") lines.push(`Disk: ${free} GB free`);
    else lines.push(`Disk: ${r.disk.level === "critical" ? "CRITICAL" : "LOW"} — ${free} GB free (below ${r.disk.level === "critical" ? r.disk.criticalFreeGB : r.disk.lowFreeGB} GB); backups and archive maintenance are deferred`);
  }

  lines.push("");
  if (r.sessions.length === 0) {
    lines.push("Sessions: none");
  } else {
    lines.push(`Sessions (${r.sessions.length} active):`);
    const width = Math.max(...r.sessions.slice(0, MAX_SESSIONS_SHOWN).map((s) => s.key.length));
    for (const s of r.sessions.slice(0, MAX_SESSIONS_SHOWN)) {
      lines.push(`  ${s.key.padEnd(width)}   ctx ${String(s.contextPct).padStart(3)}% · ${s.queries} queries · $${s.costUsd.toFixed(4)}`);
    }
    if (r.sessions.length > MAX_SESSIONS_SHOWN) {
      lines.push(`  …and ${r.sessions.length - MAX_SESSIONS_SHOWN} more`);
    }
  }

  lines.push("");
  if (r.cron.unreadable) {
    lines.push(`Scheduled tasks: store unreadable (${r.cron.unreadable})`);
    lines.push("  `tomo cron list` says why; nothing is reported as \"none\" while it cannot be read");
  } else if (r.cron.total === 0) {
    lines.push("Scheduled tasks: none");
  } else {
    const failing = r.cron.failing ? `, ${r.cron.failing} failing` : "";
    lines.push(`Scheduled tasks (${r.cron.total} — ${r.cron.enabled} enabled${failing}):`);
    const shown = r.cron.upcoming.slice(0, MAX_UPCOMING_SHOWN);
    const width = shown.length ? Math.max(...shown.map((j) => j.name.length)) : 0;
    for (const j of shown) {
      lines.push(`  ${j.name.padEnd(width)}   ${formatRelative(j.nextRunAt, now)}`);
    }
    if (r.cron.upcoming.length === 0) {
      lines.push("  no upcoming runs");
    }
  }

  return lines.join("\n");
}

/** Someone wrote to the bot and was ignored: often the owner with a wrong user ID. */
export function renderIgnoredTelegramDms(dms: readonly IgnoredDm[] | undefined, now: number): string[] {
  const described = describeIgnoredTelegramDms(dms ?? []);
  const latest = dms?.[0];
  if (!described || !latest) return [];
  return [
    `  ⚠ Telegram: ${described.detail} (last ${formatRelative(latest.lastSeenAt, now)}).`,
    `    ${described.fix}.`,
  ];
}

/** Warnings about the Mac's Messages account; nothing when all is well. */
function renderImessageChecks(checks: ImessageChecks | undefined, now: number): string[] {
  if (!checks) return [];
  const lines: string[] = [];
  const own = checks.ownerAddressOnThisMac;
  if (own) {
    lines.push(`  ⚠ iMessage: this Mac received a message at your own address ${own.address} (${formatRelative(own.lastSeenAt, now)}).`);
    lines.push(`    Tomo can't see what you send from that address. Give Tomo its own Apple ID, or remove your addresses on this Mac: ${IMESSAGE_SETUP_URL}`);
  }
  const echoes = checks.echoesIgnored;
  if (echoes) {
    lines.push(`  ⚠ iMessage: ignored ${echoes.count} message${echoes.count === 1 ? "" : "s"} sent to your own address on this Mac (Tomo answers only its own address) (last ${formatRelative(echoes.lastAt, now)}).`);
  }
  return lines;
}

/** Can something on this machine accept a TCP connection on the port? */
function probePort(port: number, host = "127.0.0.1", timeoutMs = 750): Promise<boolean> {
  return new Promise((resolve) => {
    let socket: ReturnType<typeof connect>;
    try { socket = connect({ port, host }); } catch { resolve(false); return; }
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function renderWeb(web: NonNullable<StatusReport["web"]>, now: number): string {
  if (web.listening === null) return `daemon not running (port ${web.port})`;
  const rec = web.record;
  // A connectable port is our web UI only if the supervisor says its child is
  // running: while it is starting, backing off or failed (typically "port in
  // use"), the listener may be someone else.
  const supervisedDown = rec !== null && rec.state !== "running";
  if (web.listening && !supervisedDown) return `listening on 127.0.0.1:${web.port} (\`tomo web\` prints your link)`;
  const detail: string[] = [];
  if (rec && rec.restarts > 0) detail.push(`${rec.restarts} consecutive failed start${rec.restarts === 1 ? "" : "s"}`);
  if (rec?.lastError) detail.push(`last: ${rec.lastError}`);
  const suffix = detail.length ? ` (${detail.join("; ")})` : "";
  if (rec?.state === "starting") return `starting on port ${web.port}${suffix}${web.listening ? "; the port is already taken" : ""}`;
  const holder = web.listening ? `; another process holds port ${web.port}` : "";
  if (rec?.state === "backoff" && rec.nextRetryAt !== null) {
    return `DOWN — retrying ${formatRelative(rec.nextRetryAt, now)}${suffix}${holder}`;
  }
  if (rec?.state === "failed") return `DOWN — gave up${suffix}${holder}`;
  return `DOWN — nothing listening on port ${web.port}${suffix}`;
}

export const statusCommand = new Command("status")
  .description("Show Tomo status: daemon, config, channels, web UI, sessions, scheduled tasks")
  .action(async () => {
    console.log(renderStatusReport(await gatherStatus()));
  });
