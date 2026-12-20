import { config } from "../config.js";
import { sharedTomoDb } from "../db/index.js";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { diskPressure } from "../disk-guard.js";
import { sweepStaleTempFiles } from "../fs-utils.js";
import { log } from "../logger.js";
import { type McpOAuthManager, TOKEN_REFRESH_SWEEP_INTERVAL_MS } from "../mcp/oauth.js";
import { pruneMemoryCheckText } from "../memory/checks.js";
import { memoryHistoryDir, sweepMemoryHistory } from "../memory/history.js";
import { pruneMemoryLedgerText } from "../memory/ledger.js";
import { archiveImageStripStatePath } from "../sessions/archive-image-strip.js";
import { startArchiveImageStripSweep, type ArchiveImageStripSweep } from "../sessions/archive-image-strip-sweep.js";
import type { SessionStore } from "../sessions/index.js";

const MEMORY_HISTORY_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MIGRATION_STATUS_RELOG_MS = 5 * 60_000;

function sweepMemory(dir: string) {
  try {
    const removed = sweepMemoryHistory(dir, Date.now());
    if (removed > 0) log.info({ removed }, "Removed expired memory versions");
  } catch (err) {
    log.warn({ err }, "Memory history sweep failed");
  }
  try {
    // Findings can quote the same private text as the ledger. Keep only metadata after expiry.
    const db = sharedTomoDb(config.dbPath);
    const emptied = pruneMemoryLedgerText(db, Date.now());
    if (emptied > 0) log.info({ emptied }, "Dropped the text of old memory ledger rows");
    const findings = pruneMemoryCheckText(db, Date.now());
    if (findings > 0) log.info({ emptied: findings }, "Dropped the text of old memory check findings");
  } catch (err) {
    log.warn({ err }, "Memory ledger text prune failed");
  }
}

/** Temp files of rewrites a killed process left in Tomo's home and data folders (the sessions folder sweeps its own). */
function sweepStaleTemps(tomoHome: string): void {
  const data = join(tomoHome, "data");
  let subdirs: string[] = [];
  try { subdirs = readdirSync(data, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(data, e.name)); } catch { /* none yet */ }
  const removed = [tomoHome, data, ...subdirs].reduce((n, dir) => n + sweepStaleTempFiles(dir), 0);
  if (removed > 0) log.info({ removed }, "Removed temp files of interrupted rewrites");
}

export class AgentMaintenance {
  private tokens?: ReturnType<typeof setInterval>;
  private history?: ReturnType<typeof setInterval>;
  private migration?: ReturnType<typeof setTimeout>;
  private archives?: ArchiveImageStripSweep;
  private refreshing?: Promise<void>;
  private started = false;

  /** Starts once: a second start before stop() is ignored, so no timer is left running unowned. */
  start(sessions: SessionStore, oauth: McpOAuthManager, isLive: (sdkSessionId: string) => boolean): void {
    if (this.started) return;
    this.started = true;
    const servers = config.mcpServers ?? {};
    if (Object.values(servers).some((entry) => entry.oauth)) {
      // A refresh also updates the authorization header of already mounted servers.
      const refresh = () => {
        this.refreshing = oauth.refreshExpiringTokens(servers)
          .then((names) => {
            if (names.length > 0) log.info({ servers: names }, "Refreshed expiring MCP OAuth tokens");
          })
          .catch((err) => log.warn({ err }, "MCP OAuth refresh sweep failed"));
      };
      refresh();
      this.tokens = setInterval(refresh, TOKEN_REFRESH_SWEEP_INTERVAL_MS).unref();
    }

    sweepStaleTemps(config.tomoHome);
    const dir = memoryHistoryDir(config.tomoHome);
    sweepMemory(dir);
    this.history = setInterval(() => sweepMemory(dir), MEMORY_HISTORY_SWEEP_INTERVAL_MS).unref();
    this.archives = startArchiveImageStripSweep({
      registry: sessions,
      sessionsDir: config.sessionsDir,
      statePath: archiveImageStripStatePath(config.tomoHome),
      olderThanDays: config.lcm.archiveImageStripDays,
      isLive,
      // Rewriting an archive first needs room for a temporary copy.
      deferReason: () => (diskPressure() === "critical" ? "disk space critically low" : null),
    });

    sessions.pruneLegacyStemLedger();
    const { ambiguous, sidecars, orphans } = sessions.migrationStatus();
    log.info({ ambiguous, sidecars, orphans }, "Legacy transcript migration: what is on disk");
    // Settled/deferred counts are meaningful only after incoming traffic has touched the keys.
    this.migration = setTimeout(() => {
      log.info(sessions.migrationStatus(), "Legacy transcript migration status");
    }, MIGRATION_STATUS_RELOG_MS).unref();
  }

  /** Cancel timers synchronously. Agent drains the last token exchange before closing sessions. */
  stop(): Promise<void> | undefined {
    clearInterval(this.tokens);
    clearInterval(this.history);
    this.archives?.stop();
    clearTimeout(this.migration);
    this.tokens = this.history = this.migration = this.archives = undefined;
    this.started = false;
    const refreshing = this.refreshing;
    this.refreshing = undefined;
    return refreshing;
  }
}
