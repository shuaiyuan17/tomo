import { Command } from "commander";
import { statSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";
import { openTomoDb } from "../db/index.js";
import { isEnoent } from "../fs-utils.js";
import { readOpenMemoryChecks, type MemoryCheckRow } from "../memory/checks.js";
import { memoryLedgerMissedPath } from "../memory/ledger.js";
import { memoryStatusReport } from "../memory/status.js";
import { TOMO_SESSION_KEY_ENV } from "../restart-reason.js";
import { isGroupSessionKey } from "../sessions/keys.js";

/**
 * `tomo memory`: how the memory jobs are doing. `status` and `checks` are
 * read-only (the database is opened read-only), so they run while Tomo does.
 * `verify` runs the nightly check once, now.
 */
export const memoryCommand = new Command("memory")
  .description("How memory is kept: the daily pass and weekly upkeep, writes, the nightly check, core sizes");

/**
 * A group's shell (it inherits $TOMO_SESSION_KEY) gets no answer: these
 * commands are about the owner's private memory. A sandboxed group shell could
 * not open the database anyway; this covers the one a group's owner
 * unsandboxed.
 */
export function memoryStatusRefusal(env: NodeJS.ProcessEnv = process.env, command = "tomo memory status"): string | undefined {
  const key = env[TOMO_SESSION_KEY_ENV]?.trim();
  return key && isGroupSessionKey(key) ? `${command} is for the owner's own conversation, not a group's.` : undefined;
}

function refuseFromGroup(command: string): void {
  const refusal = memoryStatusRefusal(process.env, command);
  if (refusal) {
    console.error(refusal);
    process.exit(1);
  }
}

memoryCommand
  .command("status")
  .description("The last 14 days of memory passes, writes and check results, open findings, the check backlog, writes missing from the ledger, core sizes, topic files without a description")
  .action(() => {
    refuseFromGroup("tomo memory status");
    console.log(memoryStatusReport({
      dbPath: config.dbPath,
      memoryDir: join(config.workspaceDir, "memory"),
      missedPath: memoryLedgerMissedPath(config.tomoHome),
    }));
  });

function localTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The open findings, in full: what `tomo memory checks` prints. */
export function formatMemoryChecks(rows: readonly MemoryCheckRow[]): string {
  if (rows.length === 0) return "No open findings.";
  const indent = (text: string) => text.split("\n").map((l) => `    ${l}`).join("\n");
  return [
    `${rows.length} open finding${rows.length === 1 ? "" : "s"}, oldest first:`,
    ...rows.map((r) => [
      "",
      `#${r.id}  ${r.lens} ${r.verdict.toUpperCase()}  ${r.path}  (changes ${r.writeIds.join(", ")}; found ${localTime(r.createdAt)}${r.runId !== null ? `, run ${r.runId}` : ""})`,
      `  Reason: ${r.reason || "(no longer kept)"}`,
      ...(r.evidence ? [`  Evidence: ${r.evidence}`] : []),
      ...(r.lines ? ["  Lines:", indent(r.lines)] : []),
    ].join("\n")),
  ].join("\n");
}

memoryCommand
  .command("checks")
  .description("Print the nightly check's open findings in full. They quote private memory: it refuses in a group's shell, like status")
  .action(() => {
    refuseFromGroup("tomo memory checks");
    try { statSync(config.dbPath); } catch (err) {
      if (isEnoent(err)) {
        console.log("No database yet: nothing has been recorded.");
        return;
      }
      throw err;
    }
    const db = openTomoDb(config.dbPath, { readOnly: true, allowNewerSchema: true });
    try {
      const has = Number(db.get<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'memory_checks'")?.n ?? 0) === 1;
      console.log(has ? formatMemoryChecks(db.snapshot(() => readOpenMemoryChecks(db))) : "The nightly check is not in the database yet: it starts once Tomo runs this version (restart it).");
    } finally {
      db.close();
    }
  });

memoryCommand
  .command("verify")
  .description("Run the nightly memory check once, now, on this install (HOME=<dir> for another one's ~/.tomo). It records like the nightly run: rows checked, findings in the table, the cost in the usage ledger. --dry-run only assembles the input and prints its size")
  .option("--dry-run", "Assemble tonight's input and print its size and row counts; no model call, nothing written")
  .action(async (opts: { dryRun?: boolean }) => {
    refuseFromGroup("tomo memory verify");
    const { memoryVerifyDryRun, memoryVerifyNow } = await import("./memory-verify.js");
    const out = opts.dryRun ? memoryVerifyDryRun() : await memoryVerifyNow();
    console.log(out.text);
    if (out.exitCode !== 0) process.exit(out.exitCode);
  });
