import { vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const C = await import("./helpers/ingress-cases.js");

/** IR1 at every crash point (helpers/ingress-cases.ts): scenarios with one message to answer. */

C.describeCrashes(["ONE_IMESSAGE", "ONE_TELEGRAM", "STEER_INTO_CRON"]);
