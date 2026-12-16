import type { GroupSandboxConfig } from "../../src/agent/group-fs-policy.js";
import { resolveGroupPolicy, type BarredGroupAccess } from "../../src/permissions/group-policy.js";

/** What the guards are handed for a test that states its case as `groupSandbox` config: the resolved policy of the group asked about. */
export function accessFrom(sandbox: (opts: { once: boolean }) => GroupSandboxConfig | undefined) {
  return (groupKey: string, opts: { once: boolean } = { once: true }): BarredGroupAccess =>
    resolveGroupPolicy(groupKey, { groupSandbox: sandbox(opts) }).barred;
}
