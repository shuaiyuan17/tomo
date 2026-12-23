import { isGroupSessionKey } from "../sessions/keys.js";
import { triggerSnippet, type UsageAttribution, type UsageSource } from "../usage/ledger.js";
import type { TurnSource } from "../watch/protocol.js";

/** The ledger source a turn gets when its builder does not name one. */
function defaultUsageSource(source: TurnSource, key: string): UsageSource {
  switch (source) {
    case "user": return isGroupSessionKey(key) ? "group" : "owner";
    case "cron": return "system";
    default: return "heartbeat";
  }
}

/** Whose spend a turn is in the cost ledger: what its builder named, else by how it came in, with its prompt's opening as the trigger. */
export function usageAttributionFor(spec: { source: TurnSource; key: string; prompt: string; usage?: Partial<UsageAttribution> }): UsageAttribution {
  const trigger = spec.usage?.trigger ?? triggerSnippet(spec.prompt);
  return {
    source: spec.usage?.source ?? defaultUsageSource(spec.source, spec.key),
    ...(spec.usage?.jobId ? { jobId: spec.usage.jobId } : {}),
    ...(spec.usage?.jobName ? { jobName: spec.usage.jobName } : {}),
    ...(spec.usage?.taskId ? { taskId: spec.usage.taskId } : {}),
    ...(trigger ? { trigger } : {}),
  };
}
