// The nightly check wired to config, for the daemon and `tomo memory verify`;
// only the recall binding differs.
import { join } from "node:path";
import { config } from "../config.js";
import type { VerifyRecallSource } from "../mcp/verify-tools.js";
import { ownerSessionKey } from "../owner.js";
import { spaceSessionKey } from "../sessions/keys.js";
import { isProjectSessionKey } from "../spaces/project.js";
import { usageDataDir } from "../usage/dir.js";
import { memoryVerifyLedgerRow, UsageLedger } from "../usage/ledger.js";
import { memoryHistoryDir } from "./history.js";
import { MemoryStore } from "./store.js";
import type { MemoryVerifyDeps } from "./verify.js";
import { sdkVerifySession } from "./verify-session.js";

/** The owner's DM key, which recall is bound to and the usage is charged under; undefined without an owner. */
export function verifyOwnerKey(): string | undefined {
  return config.owner ? ownerSessionKey(config.owner) : undefined;
}

/** The reason a night is skipped while Claude auth is misconfigured. */
const VERIFY_AUTH_NOT_CONFIGURED = "Claude auth is not configured (tomo doctor says why)";

/** The spaces whose memory the outside-edit scan walks: the projects, by the one judge of that. */
export const scansSpaceMemory = (spaceId: string): boolean => isProjectSessionKey(spaceSessionKey(spaceId));

/** `recall` undefined without an owner: the run is skipped. `ledger.idle()` waits for the cost rows. */
export function configuredVerifyDeps(recall: VerifyRecallSource | undefined): { deps: MemoryVerifyDeps; ledger: UsageLedger } {
  const ownerKey = verifyOwnerKey();
  const ledger = new UsageLedger(usageDataDir(config.tomoHome));
  return {
    ledger,
    deps: {
      dbPath: config.dbPath,
      // Reading only (the tools are the reading half): no ledger, no content files.
      memoryStore: () => new MemoryStore({ memoryDir: join(config.workspaceDir, "memory"), historyDir: memoryHistoryDir(config.tomoHome) }),
      // The outside-edit scan and the rotating re-check read the folder itself.
      memoryDir: join(config.workspaceDir, "memory"),
      isProjectSpace: scansSpaceMemory,
      recall,
      session: sdkVerifySession({
        model: config.memory.verify.model,
        onUsage: (u) => { if (ownerKey) void ledger.append(memoryVerifyLedgerRow(ownerKey, u, Date.now())); },
      }),
      // A fixed reason, not the auth error's own text (tomo doctor shows that).
      unavailable: () => (config.auth.error ? VERIFY_AUTH_NOT_CONFIGURED : undefined),
    },
  };
}
