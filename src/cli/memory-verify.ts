// `tomo memory verify`: the nightly memory check, once, by hand, for a trial
// on real data. `--dry-run` assembles the input exactly as tonight's run
// would and prints only its size and counts (no memory text, no model call,
// nothing written: the database is opened read-only). Without it, one check
// runs now and records like the nightly one.
import { statSync } from "node:fs";
import { config } from "../config.js";
import { openTomoDb, sharedTomoDb } from "../db/index.js";
import { isEnoent } from "../fs-utils.js";
import { memoryVerifyRunning, runMemoryVerify, storeRecallSource } from "../memory/verify.js";
import { chunkVerifyRows, countAgingOut, countUnverified, hasVerifySchema, selectVerifyRows, verifyRowCounts, verifyRowFile } from "../memory/verify-input.js";
import { VERIFY_SYSTEM_PROMPT, verifyChunkPrompt } from "../memory/verify-prompt.js";
import { configuredVerifyDeps, verifyOwnerKey } from "../memory/verify-wiring.js";
import { SessionStore } from "../sessions/store.js";

export interface CliOut { text: string; exitCode: number }

/** The database is older than this version's check (migration 6): Tomo has not been restarted since the update. */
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
export function memoryVerifyDryRun(opts: { dbPath?: string; now?: number } = {}): CliOut {
  const dbPath = opts.dbPath ?? config.dbPath;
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

/** Run one check now, as the nightly run does. */
export async function memoryVerifyNow(): Promise<CliOut> {
  const missing = noDatabase(config.dbPath);
  if (missing) return missing;
  const db = sharedTomoDb(config.dbPath);
  if (!hasVerifySchema(db)) return { text: NOT_MIGRATED, exitCode: 0 };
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
