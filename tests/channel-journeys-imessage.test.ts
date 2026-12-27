import { afterEach, describe, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { disposeJourneys, withJourney } = await import("./helpers/channel-journey-harness.js");
const { JOURNEYS, sideOf } = await import("./helpers/channel-journeys.js");

// Also after a timed-out journey, whose own clean-up (in `withJourney`) never runs.
afterEach(() => {
  disposeJourneys();
  vi.useRealTimers();
});

const CHANNEL = "imessage";
const OTHER = "telegram";

describe(`channel journeys on ${CHANNEL} (docs/channel-journeys.md)`, () => {
  for (const j of JOURNEYS) {
    const run = j[CHANNEL];
    if (typeof run !== "function") continue;
    it(`${j.id}: ${j.title}`, async () => {
      await withJourney((h) => run({ h, side: sideOf(h, CHANNEL), other: sideOf(h, OTHER) }), j.options);
    });
  }
});
