import { createSdkMcpServer, tool, type Options } from "@anthropic-ai/claude-agent-sdk";
import { config } from "../../src/config.js";
import { sdkOptions, type SessionContext } from "../../src/agent/sdk-options.js";
import { resolveGroupPolicy } from "../../src/permissions/group-policy.js";
import { openCli, probeDirs, probeEnv, tomoEnvDelta, type FakeMessagesApi, type ProbeSession } from "./cli-probe.js";

/**
 * A real CLI session with the options Tomo builds for `sessionKey`
 * (`sdkOptions`), in Tomo's workspace (`config.workspaceDir`, under the test's
 * own HOME), with only the probe's directories and model stand-in swapped in.
 * Tomo's own additions to the env (`tomoEnvDelta`) are kept.
 */
export function openTomoSession(api: FakeMessagesApi, sessionKey: string, context: Partial<SessionContext> = {}, extra: { resume?: string; env?: Record<string, string | undefined> } = {}): ProbeSession & { options: Options } {
  const internal = createSdkMcpServer({ name: "tomo-internal", version: "0.0.1", tools: [tool("list_sessions", "probe", {}, async () => ({ content: [{ type: "text" as const, text: "sessions" }] }))] });
  const options = sdkOptions(internal, extra.resume, "claude-sonnet-4-6", {
    sessionKey,
    groupAccess: (groupKey) => resolveGroupPolicy(groupKey, config).barred,
    ...context,
  }) as Options;
  const dirs = probeDirs(config.workspaceDir);
  const env = probeEnv(dirs, api, { ...tomoEnvDelta(options.env), ...extra.env });
  const session = openCli(api, { ...options, dirs, env });
  return Object.assign(session, { options });
}
