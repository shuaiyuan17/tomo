/**
 * A cloud task's spend in the usage ledger. It is billed to the API key, so
 * its rows are marked `cloud` and kept out of every estimate of what the
 * subscription's turns would cost (costs.ts, usage/cost-report.ts).
 */
import type { SubsessionRecord } from "../subsessions/types.js";
import { errorMessage } from "../../error-text.js";
import { log } from "../../logger.js";
import { USAGE_LEDGER_VERSION, type UsageLedger } from "../../usage/ledger.js";
import type { BackendRecord } from "../subsessions/backend.js";
import type { ManagedBackendDeps, ManagedUsage } from "./backend.js";

/**
 * Writes what the ledger does not have yet: the session's cost so far minus
 * what is recorded. So a turn cut short by a restart, or a row that could not
 * be written, is in the next row. The record's `ledgerCents` moves once the
 * row is on disk; as that write can fail or be cut off, the first report of a
 * task in this process also asks the ledger itself, so nothing is in two rows.
 * Both are read when the row's turn in the task's write queue comes.
 */
export function cloudSpendRecorder(
  ledger: Pick<UsageLedger, "appendFor" | "lastCloudCents">,
  deps: Pick<ManagedBackendDeps, "updateRemote"> & { getRecord(id: string): Pick<SubsessionRecord, "remote"> | undefined },
): (record: Pick<BackendRecord, "id" | "sessionKey">, usage: ManagedUsage) => Promise<void> {
  /** What the ledger has of each task, by this process's reading and writing. */
  const landed = new Map<string, number>();
  const note = (id: string, spent: number) => {
    try { deps.updateRemote(id, (r) => { r.ledgerCents = spent; }); }
    catch (err) { log.warn({ err: errorMessage(err), id }, "Could not note a cloud task's recorded spend on its record"); }
  };
  return ({ id, sessionKey }, usage) => {
    let spent = 0;
    return ledger.appendFor(sessionKey, () => {
      const remote = deps.getRecord(id)?.remote;
      if (!remote) return undefined;
      spent = remote.spentCents ?? 0;
      const noted = remote.ledgerCents ?? 0;
      if (spent <= noted) return undefined;
      if (!landed.has(id)) landed.set(id, ledger.lastCloudCents(sessionKey));
      const cents = spent - Math.max(noted, landed.get(id)!);
      if (cents <= 0) { note(id, spent); return undefined; }
      const tokens = { input: usage.inputTokens, output: usage.outputTokens, cacheRead: usage.cacheReadTokens, cacheCreated: usage.cacheCreationTokens };
      return { v: USAGE_LEDGER_VERSION, ts: Date.now(), sessionKey, source: "task", taskId: id, cloud: true, cloudCents: spent, costUsd: cents / 100, tokens };
    }, () => {
      landed.set(id, spent);
      note(id, spent);
    });
  };
}
