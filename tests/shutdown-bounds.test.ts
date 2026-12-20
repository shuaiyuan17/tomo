import { describe, expect, it } from "vitest";
import { SHUTDOWN_DEADLINE_MS } from "../src/cli/service.js";
import {
  ACP_SHUTDOWN_TIMEOUT_MS, CHANNEL_QUIESCE_TIMEOUT_MS, CHANNEL_TEARDOWN_TIMEOUT_MS, FORCE_COMPACT_SHUTDOWN_TIMEOUT_MS,
  MCP_SWEEP_SHUTDOWN_TIMEOUT_MS, OPENCODE_SHUTDOWN_TIMEOUT_MS, REWIND_SHUTDOWN_TIMEOUT_MS, USAGE_LEDGER_SHUTDOWN_TIMEOUT_MS,
} from "../src/agent/shutdown-step.js";
import { DOORBELL_SHUTDOWN_TIMEOUT_MS } from "../src/agent/doorbell.js";
import { SHUTDOWN_FLUSH_TIMEOUT_MS, SHUTDOWN_MCP_DRAIN_TIMEOUT_MS } from "../src/agent/live-session-manager.js";
import { VERIFY_SETTLE_MS } from "../src/memory/verify.js";

/** Synchronous work between the steps (closing sessions, recording the inbox) and a slow event loop. */
const MARGIN_MS = 4_000;

// Every awaited step of a signal-driven shutdown, in the order it runs
// (cli/start.ts stopParts, then Agent.stop and LiveSessionManager.stop). They
// run one after another, so the worst case is their sum.
const STEPS: Array<[string, number]> = [
  ["memory check settle (stopParts)", VERIFY_SETTLE_MS],
  ["forced compaction stop", FORCE_COMPACT_SHUTDOWN_TIMEOUT_MS],
  ["task backends (ACP)", ACP_SHUTDOWN_TIMEOUT_MS],
  ["mcp token sweep", MCP_SWEEP_SHUTDOWN_TIMEOUT_MS],
  ["channel quiesce", CHANNEL_QUIESCE_TIMEOUT_MS],
  ["rewind", REWIND_SHUTDOWN_TIMEOUT_MS],
  ["manager: hot-mount drain", SHUTDOWN_MCP_DRAIN_TIMEOUT_MS],
  ["manager: in-flight turn flush", SHUTDOWN_FLUSH_TIMEOUT_MS],
  ["opencode runtime", OPENCODE_SHUTDOWN_TIMEOUT_MS],
  ["usage ledger", USAGE_LEDGER_SHUTDOWN_TIMEOUT_MS],
  ["doorbell", DOORBELL_SHUTDOWN_TIMEOUT_MS],
  ["channel teardown", CHANNEL_TEARDOWN_TIMEOUT_MS],
];

describe("shutdown step bounds", () => {
  it("add up to less than the shutdown deadline, with margin", () => {
    const total = STEPS.reduce((sum, [, ms]) => sum + ms, 0);
    expect(total + MARGIN_MS, STEPS.map(([name, ms]) => `${name}: ${ms}`).join("\n")).toBeLessThanOrEqual(SHUTDOWN_DEADLINE_MS);
  });
});
