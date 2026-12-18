import { Command } from "commander";
import { statSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";
import { openTomoDb } from "../db/index.js";
import { isEnoent } from "../fs-utils.js";
import { readAllMemoryChecks, readUnresolvedMemoryChecks, type MemoryCheckRow } from "../memory/checks.js";
import { memoryLedgerMissedPath } from "../memory/ledger.js";
import { memoryStatusReport } from "../memory/status.js";
import { TOMO_SESSION_KEY_ENV } from "../restart-reason.js";
import { isGroupSessionKey, isTaskSessionKey } from "../sessions/keys.js";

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
 * unsandboxed. The commands that print finding text or run the check
 * (`checks`, `verify`) refuse a sub-session's shell (`task:` keys) too:
 * findings quote private memory, and a sub-session's report goes wherever
 * its brief says.
 */
export function memoryStatusRefusal(env: NodeJS.ProcessEnv = process.env, command = "tomo memory status"): string | undefined {
  const key = env[TOMO_SESSION_KEY_ENV]?.trim();
  if (!key) return undefined;
  if (isGroupSessionKey(key)) return `${command} is for the owner's own conversation, not a group's.`;
  if (command !== "tomo memory status" && isTaskSessionKey(key)) return `${command} is for the owner's own conversation, not a sub-session's.`;
  return undefined;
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
  .description("The last 14 days of memory passes, writes and check results, open findings, the check backlog, edits outside the memory tools, the re-check of old content, the owner's corrections, writes missing from the ledger, core sizes, topic files without a description")
  .action(() => {
    refuseFromGroup("tomo memory status");
    console.log(memoryStatusReport({
      dbPath: config.dbPath,
      memoryDir: join(config.workspaceDir, "memory"),
      missedPath: memoryLedgerMissedPath(config.tomoHome),
      act: config.memory.verify.act,
    }));
  });

function localTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** How a finding stands, for `tomo memory checks`. */
function standing(r: MemoryCheckRow): string {
  const listed = `shown on ${r.timesListed} day${r.timesListed === 1 ? "" : "s"}`;
  const closed = r.resolvedAt !== undefined ? ` ${localTime(r.resolvedAt)}` : "";
  return `${r.status}${closed}, ${listed}`;
}

/**
 * The findings, in full: what `tomo memory checks` prints. Without `all`, the
 * ones still to be handled (open, parked, waiting for the owner); with it,
 * every one, closed ones with how they were closed.
 */
export function formatMemoryChecks(rows: readonly MemoryCheckRow[], opts: { all?: boolean } = {}): string {
  if (rows.length === 0) return opts.all ? "No findings recorded." : "No open findings.";
  const indent = (text: string) => text.split("\n").map((l) => `    ${l}`).join("\n");
  const what = opts.all ? "finding" : "open finding";
  return [
    `${rows.length} ${what}${rows.length === 1 ? "" : "s"}, oldest first${opts.all ? "" : " (open, parked or waiting for the owner; --all adds the closed ones)"}:`,
    ...rows.map((r) => [
      "",
      `#${r.id}  ${r.lens} ${r.verdict.toUpperCase()}  ${r.path}  (${r.kind === "recheck" ? "re-check of the file" : `changes ${r.writeIds.join(", ")}`}; found ${localTime(r.createdAt)}${r.runId !== null ? `, run ${r.runId}` : ""})`,
      `  Status: ${standing(r)}`,
      ...(r.resolution ? [`  Note: ${r.resolution}`] : []),
      `  Reason: ${r.reason || "(no longer kept)"}`,
      ...(r.evidence ? [`  Evidence: ${r.evidence}`] : []),
      ...(r.lines ? ["  Lines:", indent(r.lines)] : []),
    ].join("\n")),
  ].join("\n");
}

memoryCommand
  .command("checks")
  .description("Print the nightly check's findings still to be handled (open, parked, waiting for the owner) in full, with their status and how often the daily pass listed them; --all adds the closed ones and how they were closed. They quote private memory: it refuses in a group's shell, like status")
  .option("--all", "Every finding, closed ones (fixed, dismissed) included, with the note they were closed with")
  .action((opts: { all?: boolean }) => {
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
      console.log(has
        ? formatMemoryChecks(db.snapshot(() => (opts.all ? readAllMemoryChecks(db) : readUnresolvedMemoryChecks(db))), { all: opts.all === true })
        : "The nightly check is not in the database yet: it starts once Tomo runs this version (restart it).");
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
    const out = opts.dryRun ? memoryVerifyDryRun({ memoryDir: join(config.workspaceDir, "memory") }) : await memoryVerifyNow();
    console.log(out.text);
    if (out.exitCode !== 0) process.exit(out.exitCode);
  });
