// `tomo memory verify`: the nightly memory check, once, by hand, for a trial
// on real data. `--dry-run` assembles the input exactly as tonight's run
// would and prints only its size and counts (no memory text, no model call,
// nothing written: the database is opened read-only). Without it, one check
// runs now and records like the nightly one.
import { statSync } from "node:fs";
import { config } from "../config.js";
import { DbSchemaTooNewError, openTomoDb, sharedTomoDb } from "../db/index.js";
import { TOMO_DB_MIGRATIONS } from "../db/schema.js";
import { isEnoent } from "../fs-utils.js";
import { memoryVerifyRunning, runMemoryVerify, storeRecallSource } from "../memory/verify.js";
import { chunkVerifyRows, countAgingOut, countUnverified, hasVerifySchema, selectVerifyRows, VERIFY_NIGHT_MAX_BYTES, verifyRowCounts, verifyRowFile } from "../memory/verify-input.js";
import { VERIFY_SYSTEM_PROMPT, verifyChunkPrompt } from "../memory/verify-prompt.js";
import { configuredVerifyDeps, verifyOwnerKey } from "../memory/verify-wiring.js";
import { hasOutsideSchema, OUTSIDE_SCAN_MAX_FILE_BYTES, planOutsideEdits, scanMemoryFiles } from "../memory/outside.js";
import { dueRecheckFiles, pickRecheckFiles, RECHECK_MAX_BYTES, VERIFY_RECHECK_NOTE } from "../memory/recheck.js";
import { SessionStore } from "../sessions/store.js";

export interface CliOut { text: string; exitCode: number }

/** The database is older than this version (its check, migration 6, or a later step): Tomo has not been restarted since the update. */
const NOT_MIGRATED = "The nightly check is not in the database yet: it starts once Tomo runs this version (restart it).";

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;

function noDatabase(dbPath: string): CliOut | undefined {
  try { statSync(dbPath); } catch (err) {
    if (isEnoent(err)) return { text: "No database yet: nothing has been recorded.", exitCode: 0 };
    return { text: `The database could not be read: ${(err as Error).message}`, exitCode: 1 };
  }
  return undefined;
}

function settingsLines(): string[] {
  const v = config.memory.verify;
  return [
    `Nightly check: ${v.enabled ? "on" : "off"} (memory.verify.enabled), model ${v.model}; ${v.act ? "act: findings go to the owner's DM (memory.verify.act)" : "shadow: findings are only recorded (memory.verify.act off)"}`,
    `Owner: ${verifyOwnerKey() ?? "none configured (the check would be skipped)"}${config.auth.error ? `; auth: ${config.auth.error}` : ""}`,
  ];
}

/** What tonight's run would check, by size and count only. */
export function memoryVerifyDryRun(opts: { dbPath?: string; now?: number; memoryDir?: string } = {}): CliOut {
  const dbPath = opts.dbPath ?? config.dbPath;
  // The outside-edit scan and the re-check read the memory folder: only when given one (the CLI gives this install's).
  const memoryDir = opts.memoryDir;
  const now = opts.now ?? Date.now();
  const missing = noDatabase(dbPath);
  if (missing) return missing;
  const db = openTomoDb(dbPath, { readOnly: true, allowNewerSchema: true });
  try {
    return db.snapshot(() => {
      const hasLedger = Number(db.get<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'memory_writes'")?.n ?? 0) === 1;
      if (!hasLedger) return { text: "The ledger is not in the database yet: it starts once Tomo runs this version (restart it).", exitCode: 0 };
      if (!hasVerifySchema(db)) return { text: NOT_MIGRATED, exitCode: 0 };
      const unverified = countUnverified(db);
      const aging = countAgingOut(db, now);
      const sel = selectVerifyRows(db, now);
      const chunks = chunkVerifyRows(sel.rows);
      const c = verifyRowCounts(sel.rows);
      const lines = [
        ...settingsLines(),
        `Unverified changes: ${unverified}; ${aging} of them waited over the limit and would be given up on (not checked)`,
        `Tonight's input: ${c.rows} changes to ${c.files} files, ${kb(sel.bytes)} of delta text; ${c.ownerRows} from the owner's conversation (all four lenses), ${c.otherRows} from groups and tasks (preservation and placement only); ${c.truncated} truncated, ${c.moves} moves`,
        `Left for a later night: ${sel.left} changes (${kb(sel.leftBytes)})`,
        ...(memoryDir ? gapDryRunLines(db, memoryDir, now, sel.left, sel.bytes, new Set(sel.rows.flatMap((r) => [r.path, verifyRowFile(r)]))) : []),
        `System prompt: ${kb(Buffer.byteLength(VERIFY_SYSTEM_PROMPT, "utf8"))}`,
        `Sessions: ${chunks.length}`,
        ...chunks.map((chunk, i) => {
          const prompt = verifyChunkPrompt(chunk, { now, part: i + 1, parts: chunks.length });
          return `  ${i + 1}: ${chunk.rows.length} changes to ${new Set(chunk.rows.map(verifyRowFile)).size} files, ${kb(chunk.bytes)} of delta, prompt ${kb(Buffer.byteLength(prompt, "utf8"))}`;
        }),
        "Nothing was sent to a model and nothing was written.",
      ];
      return { text: lines.join("\n"), exitCode: 0 };
    });
  } finally {
    db.close();
  }
}

/** What tonight's outside-edit scan and re-check would do, by count only (reads the memory folder; writes nothing). */
function gapDryRunLines(db: ReturnType<typeof openTomoDb>, memoryDir: string, now: number, left: number, usedBytes: number, changed: ReadonlySet<string>): string[] {
  if (!hasOutsideSchema(db)) return [NOT_MIGRATED];
  let scan: ReturnType<typeof scanMemoryFiles>;
  try { scan = scanMemoryFiles(memoryDir, now); } catch (err) {
    return [`Memory folder: could not be scanned (${(err as Error).message}): no outside-edit scan, no re-check`];
  }
  const plan = planOutsideEdits(db, scan);
  const outside = !plan
    ? "Edits outside the memory tools: the scan was incomplete, nothing would be recorded"
    : plan.baseline
      ? `Edits outside the memory tools: no baseline yet; this run would take one (${scan.files.length} files), recording nothing`
      : `Edits outside the memory tools: ${plan.edits.length} would be recorded (${plan.edits.filter((e) => e.kind === "created").length} created, ${plan.edits.filter((e) => e.kind === "changed").length} changed, ${plan.edits.filter((e) => e.kind === "deleted").length} deleted)`;
  const tooLarge = scan.files.filter((f) => f.tooLarge).length;
  const due = dueRecheckFiles(db, scan, now).filter((f) => !changed.has(f.path));
  const budget = Math.min(RECHECK_MAX_BYTES, VERIFY_NIGHT_MAX_BYTES - usedBytes);
  const picked = left > 0 ? [] : pickRecheckFiles(due, budget);
  return [
    tooLarge > 0 ? `${outside}; ${tooLarge} file${tooLarge === 1 ? "" : "s"} over ${OUTSIDE_SCAN_MAX_FILE_BYTES / 1024} KB not read (kept at their last known version)` : outside,
    `Re-check of old content: ${due.length} files due; tonight ${picked.length}${left > 0 ? " (none: the changes leave some for a later night)" : ""}. ${VERIFY_RECHECK_NOTE}`,
  ];
}

/**
 * Why the check cannot run on the database at `dbPath` now, judged read-only;
 * undefined when it can. The CLI does not migrate the database: one older
 * than this version is the daemon's to bring up when it restarts on this
 * version (it may still be running the code from before the update), and one
 * newer than this version needs this CLI updated.
 */
export function verifyDbNotReady(dbPath: string): CliOut | undefined {
  let probe: ReturnType<typeof openTomoDb>;
  try {
    probe = openTomoDb(dbPath, { readOnly: true });
  } catch (err) {
    if (err instanceof DbSchemaTooNewError) return { text: err.message, exitCode: 1 };
    return { text: `The database could not be read: ${(err as Error).message}`, exitCode: 1 };
  }
  try {
    const latest = TOMO_DB_MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 0);
    return probe.schemaVersion() < latest || !hasVerifySchema(probe) ? { text: NOT_MIGRATED, exitCode: 0 } : undefined;
  } finally {
    probe.close();
  }
}

/** Run one check now, as the nightly run does. */
export async function memoryVerifyNow(): Promise<CliOut> {
  const missing = noDatabase(config.dbPath) ?? verifyDbNotReady(config.dbPath);
  if (missing) return missing;
  // Current already (checked above): this open migrates nothing.
  const db = sharedTomoDb(config.dbPath);
  if (memoryVerifyRunning(db, Date.now())) {
    return { text: "A memory check is already running (the daemon's, or another tomo memory verify). Try again when it has finished.", exitCode: 1 };
  }
  const ownerKey = verifyOwnerKey();
  // Recall bound to the owner's DM, read from a read-only session store: this
  // process writes no transcript and no registry.
  const recall = ownerKey
    ? storeRecallSource(new SessionStore(config.sessionsDir, 0, config.sdkSessionsDir, { readOnly: true }), ownerKey)
    : undefined;
  const { deps, ledger } = configuredVerifyDeps(recall);
  const abort = new AbortController();
  const onSigint = () => abort.abort();
  process.once("SIGINT", onSigint);
  try {
    const r = await runMemoryVerify(deps, abort.signal);
    await ledger.idle();
    const lines = [
      ...settingsLines(),
      `Outcome: ${r.outcome}${r.reason ? ` (${r.reason})` : ""}`,
      `Changes: ${r.rows} selected, ${r.checked} checked, ${r.left} left for a later night, ${r.agedOut} given up on (waited too long), ${r.gaveUp} given up on (two sessions left them without every verdict)`,
      `Re-check of old content: ${r.recheckOffered} files offered, ${r.rechecked} judged, ${r.recheckFound} findings`,
      `Edits outside the memory tools: ${r.outside === undefined ? "not scanned" : r.outside.partial ? "the scan was incomplete, nothing recorded" : r.outside.baseline ? "took the first baseline, nothing recorded" : `${r.outside.recorded} recorded`}`,
      `Owner corrections recognised: ${r.corrections}`,
      `Sessions run: ${r.chunks}; findings recorded: ${r.found}${r.found > 0 ? " (tomo memory checks lists them)" : ""}`,
      `Tool calls: ${Object.entries(r.toolCalls).map(([n, c]) => `${n} ${c}`).join(", ") || "none"}`,
    ];
    // One more try (the CLI has no later tick); else the row stays `running`
    // until its heartbeat is stale and the next check records it interrupted.
    if (r.retryFinish && !r.retryFinish()) {
      lines.push("The run's outcome could not be recorded: it shows as running until the next check finds it stale and records it as interrupted.");
    }
    return { text: lines.join("\n"), exitCode: r.outcome === "failed" || r.outcome === "interrupted" ? 1 : 0 };
  } finally {
    process.off("SIGINT", onSigint);
  }
}
