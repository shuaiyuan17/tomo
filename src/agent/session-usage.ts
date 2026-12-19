import type { AllDeps } from "../all-deps.js";
import type { ForceSummaryUsage } from "../lcm/force-summarizer.js";
import type { SessionStore } from "../sessions/index.js";
import { forceSummaryLedgerRow, type UsageLedger, type UsageLedgerRow } from "../usage/ledger.js";
import { watchBus } from "../watch/bus.js";
import type { LiveSessionManagerDeps } from "./live-session-manager-deps.js";

/** One turn can produce several rows. Only committed rows advance costs and resume counters. */
export function sessionUsage(sessions: SessionStore, ledger: UsageLedger) {
  function addTotals(key: string, { costUsd, tokens }: UsageLedgerRow) {
    sessions.addOutsideUsage(key, {
      costUsd, inputTokens: tokens.input, outputTokens: tokens.output,
      cacheReadTokens: tokens.cacheRead, cacheCreationTokens: tokens.cacheCreated,
    });
  }

  const live = {
    async getUsageBaseline(key, sdkSessionId) {
      await ledger.idle();
      const snapshot = ledger.lastSnapshot(key, sdkSessionId);
      // An explicit reset (null) supersedes the registry. Older sessions may have no ledger row.
      return snapshot === undefined ? sessions.getUsageBaseline(key) : snapshot ?? undefined;
    },
    updateStats(key, { costUsd, contextUsed, contextMax, contextEstimated, contextBreakdown }) {
      sessions.updateStats(key, {
        contextUsed, contextMax, contextEstimated, contextBreakdown,
        costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
      });
      watchBus.publish({
        type: "turn.stats", sessionKey: key, costUsd, contextUsed, contextMax,
        ...(contextEstimated ? { contextEstimated: true } : {}),
      });
    },
    recordUsage(key, build, onWritten) {
      void ledger.appendFor(key, build, (row) => {
        onWritten();
        sessions.setUsageBaseline(key, row.snapshot ?? null);
        addTotals(key, row);
      });
    },
  } satisfies AllDeps<Pick<LiveSessionManagerDeps, "getUsageBaseline" | "updateStats" | "recordUsage">>;

  // The summarizer runs in its own CLI process and leaves the conversation's baseline alone.
  function recordSummary(key: string, usage: ForceSummaryUsage) {
    const row = forceSummaryLedgerRow(key, usage, Date.now());
    void ledger.append(row, () => addTotals(key, row));
  }

  return { live, recordSummary };
}
