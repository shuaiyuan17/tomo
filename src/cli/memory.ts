import { Command } from "commander";
import { join } from "node:path";
import { config } from "../config.js";
import { memoryLedgerMissedPath } from "../memory/ledger.js";
import { memoryStatusReport } from "../memory/status.js";
import { TOMO_SESSION_KEY_ENV } from "../restart-reason.js";
import { isGroupSessionKey } from "../sessions/keys.js";

/**
 * `tomo memory`: how the memory jobs are doing. `status` is read-only (the
 * database is opened read-only), so it runs while Tomo does.
 */
export const memoryCommand = new Command("memory")
  .description("How memory is kept: the daily pass and weekly upkeep, writes, core sizes");

/**
 * A group's shell (it inherits $TOMO_SESSION_KEY) gets no answer: the report
 * is about the owner's private memory jobs. A sandboxed group shell could not
 * open the database anyway; this covers the one a group's owner unsandboxed.
 */
export function memoryStatusRefusal(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const key = env[TOMO_SESSION_KEY_ENV]?.trim();
  return key && isGroupSessionKey(key) ? "tomo memory status is for the owner's own conversation, not a group's." : undefined;
}

memoryCommand
  .command("status")
  .description("The last 14 days of memory passes and writes, writes missing from the ledger, core sizes, topic files without a description")
  .action(() => {
    const refusal = memoryStatusRefusal();
    if (refusal) {
      console.error(refusal);
      process.exit(1);
    }
    console.log(memoryStatusReport({
      dbPath: config.dbPath,
      memoryDir: join(config.workspaceDir, "memory"),
      missedPath: memoryLedgerMissedPath(config.tomoHome),
    }));
  });
