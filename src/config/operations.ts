import { z } from "zod";
import { block, boolLike, envVar, issues, positiveInt, validated } from "./validate.js";
import { expandTilde, HOME } from "./paths.js";

/** The daemon log (`logs/tomo.log`) rotation, src/log-rotation.ts. */
export interface LogsConfig {
  /** Rotate the live file once it reaches this many megabytes (MiB). Default 50. */
  maxSizeMB: number;
  /** Rotated files kept: `tomo.log.1` plain, the older ones gzipped. Default 5. */
  keep: number;
}

export const DEFAULT_LOGS: LogsConfig = { maxSizeMB: 50, keep: 5 };

/** Free-space guard for the disk holding `~/.tomo`, src/disk-guard.ts. */
export interface DiskGuardConfig {
  enabled: boolean;
  /** Below this many GB free: warn in the log and `tomo status`, and
   *  `tomo backup create` onto the same disk refuses unless forced. Default 8. */
  lowFreeGB: number;
  /** Below this many GB free: also tell the owner, once until the disk is
   *  back above `lowFreeGB`, and defer the archive image strip. Default 3.
   *  Never above `lowFreeGB`. */
  criticalFreeGB: number;
  /** Minutes between checks. Default 5. */
  checkMinutes: number;
  /** The path whose volume is watched. Null: the Tomo home directory. */
  path: string | null;
}

export const DEFAULT_DISK_GUARD: DiskGuardConfig = { enabled: true, lowFreeGB: 8, criticalFreeGB: 3, checkMinutes: 5, path: null };

export interface MetricsConfig {
  /** Serve Prometheus metrics + write the activity log. Default false. */
  enabled: boolean;
  /** Port for http://127.0.0.1:<port>/metrics (loopback-only by design). */
  port: number;
  /** Also write ~/.tomo/logs/activity.ndjson for log shippers (Loki). */
  activityLog: boolean;
  /** Include transcript message text in the activity log. Disable if the log
   *  is shipped off this machine. */
  includeMessageText: boolean;
}

const DEFAULT_METRICS: MetricsConfig = {
  enabled: false,
  port: 9464,
  activityLog: true,
  includeMessageText: true,
};

export interface BackupConfig {
  /** Where `tomo backup` writes, lists, prunes and restores from: the
   *  `backup.dir` key, `~` expanded. Null = not set, the default
   *  `~/Backups/tomo`. */
  dir: string | null;
  /** Why a `backup.dir` that was set could not be used, or null. There is no
   *  fall-back to the default: that would write a multi-gigabyte archive onto
   *  the disk the setting keeps it off, so `tomo backup` refuses
   *  (src/cli/backup.ts). */
  error: string | null;
  /** Days of local backups `tomo backup create` keeps (`backup.retentionDays`,
   *  TOMO_BACKUP_RETENTION_DAYS). Default 7: each is a full copy, and the local
   *  one is one leg of three. */
  retentionDays: number;
}

const DEFAULT_BACKUP_RETENTION_DAYS = 7;

/**
 * At least a day: 0 would prune the backup just made (its name is
 * minute-granular, so older than now). At most ten years: past that a value
 * is a units mix-up (a week in milliseconds), and pruning silently stops.
 */
const retentionDaysSchema = z.coerce.number().finite().min(1, "expected at least 1 (day)").max(3650, "expected at most 3650 (days)");

/**
 * Validate the metrics block field by field.
 *
 * Falling the whole object back to DEFAULT_METRICS on one bad field would be
 * unsafe: the defaults turn `activityLog` and `includeMessageText` on, so a
 * typo in `port` would start writing transcript text into activity.ndjson for
 * an owner who turned it off. Only the offending field falls back, with its
 * own entry in `configIssues`.
 */
export function parseMetricsConfig(raw: unknown): MetricsConfig {
  const entry = block("metrics", raw);
  return {
    activityLog: validated("metrics.activityLog", boolLike, entry.activityLog, DEFAULT_METRICS.activityLog),
    includeMessageText: validated(
      "metrics.includeMessageText",
      boolLike,
      entry.includeMessageText,
      DEFAULT_METRICS.includeMessageText,
    ),
    enabled: validated(
      "metrics.enabled (TOMO_METRICS)",
      boolLike,
      envVar("TOMO_METRICS") ?? entry.enabled,
      DEFAULT_METRICS.enabled,
    ),
    port: validated(
      "metrics.port (TOMO_METRICS_PORT)",
      positiveInt,
      envVar("TOMO_METRICS_PORT") ?? entry.port,
      DEFAULT_METRICS.port,
    ),
  };
}

/** Field by field: one bad value falls back alone. */
export function parseLogsConfig(raw: unknown): LogsConfig {
  const entry = block("logs", raw);
  return {
    maxSizeMB: validated("logs.maxSizeMB", z.coerce.number().finite().min(1, "expected at least 1 (MB)").max(4096), entry.maxSizeMB, DEFAULT_LOGS.maxSizeMB),
    keep: validated("logs.keep", z.coerce.number().int("expected a whole number").min(1).max(100), entry.keep, DEFAULT_LOGS.keep),
  };
}

/** Field by field: one bad value falls back alone; a critical level above the low one falls back to the defaults for both. */
export function parseDiskGuardConfig(raw: unknown): DiskGuardConfig {
  const entry = block("diskGuard", raw);
  const d = DEFAULT_DISK_GUARD;
  const gb = z.coerce.number().finite().min(0, "expected a non-negative number of GB");
  let lowFreeGB = validated("diskGuard.lowFreeGB", gb, entry.lowFreeGB, d.lowFreeGB);
  let criticalFreeGB = validated("diskGuard.criticalFreeGB", gb, entry.criticalFreeGB, d.criticalFreeGB);
  if (criticalFreeGB > lowFreeGB) {
    issues.push(`diskGuard: criticalFreeGB (${criticalFreeGB}) must not be above lowFreeGB (${lowFreeGB})`);
    lowFreeGB = d.lowFreeGB;
    criticalFreeGB = d.criticalFreeGB;
  }
  const pathRaw = validated("diskGuard.path", z.string().trim().min(1).nullable(), entry.path ?? null, d.path);
  return {
    enabled: validated("diskGuard.enabled", boolLike, entry.enabled, d.enabled),
    lowFreeGB,
    criticalFreeGB,
    checkMinutes: validated("diskGuard.checkMinutes", z.coerce.number().finite().min(1, "expected at least 1 minute").max(1440), entry.checkMinutes, d.checkMinutes),
    path: pathRaw === null ? null : expandTilde(pathRaw, HOME),
  };
}

/** `backup.dir`: absolute or `~`-rooted. A relative path has no obvious
 *  base, and resolving it against `~/.tomo` would put the backups inside the
 *  tree they copy. */
const backupDirSchema = z.string().trim().min(1, "expected a non-empty path").refine(
  (p) => (p.startsWith("/") || p === "~" || p.startsWith("~/")) && !p.includes("$"),
  "must be an absolute (or ~/) path, without $VARIABLES",
);

export function parseBackupConfig(raw: unknown, fileProblems: readonly string[]): BackupConfig {
  const before = issues.length;
  const entry = block("backup", raw);
  const dirRaw = validated("backup.dir", backupDirSchema, entry.dir, null);
  // `validated` falls back to the default directory, the one outcome to avoid
  // here, so the problem is also carried on the value for `tomo backup`.
  const dirIssues = issues.slice(before);
  const retentionDays = validated(
    "backup.retentionDays (TOMO_BACKUP_RETENTION_DAYS)",
    retentionDaysSchema,
    envVar("TOMO_BACKUP_RETENTION_DAYS") ?? entry.retentionDays,
    DEFAULT_BACKUP_RETENTION_DAYS,
  );
  // An unreadable config.json says nothing about whether `backup.dir` was set,
  // and the default could be the disk the setting keeps the archive off.
  const problems = fileProblems.length > 0 ? fileProblems : dirIssues;
  if (problems.length > 0) return { dir: null, error: problems.join("; "), retentionDays };
  if (dirRaw === null) return { dir: null, error: null, retentionDays };
  // `~` only. Not expandUserPath: its `$VAR` expansion turns an unset
  // variable into "", so `~/$DISK/backups` could quietly become a directory
  // on the home disk.
  return { dir: expandTilde(dirRaw, HOME), error: null, retentionDays };
}
