import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { buildSdkEnv } from "../src/agent/sdk-options.js";
import { subscriptionProfileEnv } from "../src/agent/subscription-profiles.js";
import { closeProbes, fakeApi, waitFor, type FakeMessagesApi } from "./helpers/cli-probe.js";
import { openTomoSession } from "./helpers/cli-probe-tomo.js";
import { cliCredentialEnvNames, cliReadsEnv } from "./helpers/cli-binary.js";
import { CLI_CONTRACT, contractDiff } from "./helpers/cli-contract.js";

// The env and inline settings Tomo hands the REAL CLI, one by one: that the
// CLI reads each name, and, where an offline turn can show it, that each does
// what Tomo set it for. Every behaviour probe has a control run with Tomo's
// choice undone, so a setting that stops working fails the probe instead of
// passing on nothing. docs/cli-contract.md, inventory section 4.

afterEach(closeProbes);
beforeEach(() => { config.web = { ...config.web, enabled: false }; });

const OWNER = "dm:owner";
const GROUP = "telegram:-100271";
const TASK = "task:probe1";
const put = (path: string, body: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };

/** The env names Tomo sets on a CLI, over the sessions it builds, beside the ones it removes. */
function namesTomoSets(): string[] {
  const builds = [
    buildSdkEnv({ disableAutoCompact: false, model: "claude-sonnet-4-6", sessionKey: OWNER }),
    buildSdkEnv({ disableAutoCompact: true, model: "claude-sonnet-4-6", sessionKey: GROUP, groupSteered: true, cliTempDir: "/probe-temp" }),
    buildSdkEnv({ disableAutoCompact: false, model: "claude-sonnet-4-6", sessionKey: TASK, unattended: true }),
  ];
  const set = new Set(builds.flatMap((env) => Object.keys(env).filter((name) => env[name] !== undefined && env[name] !== process.env[name])));
  // Set only with `subsessions.maxContextTokens` configured.
  set.add("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
  // Tomo's own, for the shell and `tomo` commands, not the CLI's.
  return [...set].filter((name) => !name.startsWith("TOMO_")).sort();
}

const REMOVED = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_PLUGIN_DIRS"];

/**
 * Credential and provider names the CLI reads that `subscriptionProfileEnv`
 * passes through to another account's CLI, each with why. A name here that is
 * not provider-scoped or unrelated is a finding (docs/cli-contract.md).
 */
const KEPT_BY_PROFILES: Record<string, string> = {
  ANTHROPIC_AWS_API_KEY: "provider-scoped: read with CLAUDE_CODE_USE_ANTHROPIC_AWS, which is removed",
  ANTHROPIC_AWS_BASE_URL: "provider-scoped (USE_ANTHROPIC_AWS)",
  ANTHROPIC_AWS_WORKSPACE_ID: "provider-scoped (USE_ANTHROPIC_AWS)",
  ANTHROPIC_BEDROCK_BASE_URL: "provider-scoped (USE_BEDROCK)",
  ANTHROPIC_BEDROCK_MANTLE_BASE_URL: "provider-scoped (USE_MANTLE)",
  ANTHROPIC_FOUNDRY_API_KEY: "provider-scoped (USE_FOUNDRY)",
  ANTHROPIC_FOUNDRY_AUTH_TOKEN: "provider-scoped (USE_FOUNDRY)",
  ANTHROPIC_FOUNDRY_BASE_URL: "provider-scoped (USE_FOUNDRY)",
  ANTHROPIC_GOOGLE_CLOUD_BASE_URL: "provider-scoped (USE_ANTHROPIC_GOOGLE_CLOUD)",
  ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID: "provider-scoped (USE_ANTHROPIC_GOOGLE_CLOUD)",
  ANTHROPIC_VERTEX_BASE_URL: "provider-scoped (USE_VERTEX)",
  ANTHROPIC_VERTEX_PROJECT_ID: "provider-scoped (USE_VERTEX)",
  CLAUDE_BRIDGE_BASE_URL: "remote-control bridge, not inference",
  CLAUDE_BRIDGE_OAUTH_TOKEN: "remote-control bridge, not inference",
  CLAUDE_CODE_ARTIFACTS_API_BASE_URL: "artifact service, not inference",
  CLAUDE_CODE_ARTIFACT_ASSET_BASE_URL: "artifact service, not inference",
  CLAUDE_CODE_ARTIFACT_LIVE_BASE_URL: "artifact service, not inference",
  CLAUDE_CODE_ARTIFACT_SYNC_BASE_URL: "artifact service, not inference",
  CLAUDE_CODE_ARTIFACT_VIEWER_BASE_URL: "artifact service, not inference",
  CLAUDE_CODE_GB_BASE_URL: "feature flags, not inference",
  CLAUDE_CODE_MEMORY_API_BASE_URL: "memory service, not inference",
  CLAUDE_CODE_SKIP_PROFILE: "not a credential",
  CLAUDE_CODE_STOP_ON_UNUSABLE_PROFILE: "not a credential",
  CLAUDE_CODE_USE_COWORK_PLUGINS: "not a provider",
  CLAUDE_CODE_USE_POWERSHELL_TOOL: "not a provider",
  CLAUDE_RUNNER_API_BASE_URL: "self-hosted runner, not this CLI's inference",
  CLAUDE_CODE_USE_NATIVE_FILE_SEARCH: "not a provider",
  // Unreviewed: each may select an account, an auth flow or an endpoint (Findings).
  ANTHROPIC_ENVIRONMENT_KEY: "UNREVIEWED",
  ANTHROPIC_IDENTITY_TOKEN: "UNREVIEWED",
  ANTHROPIC_IDENTITY_TOKEN_FILE: "UNREVIEWED",
  CLAUDE_API_KEY: "UNREVIEWED",
  CLAUDE_CODE_API_BASE_URL: "UNREVIEWED",
  CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "UNREVIEWED",
  CLAUDE_CODE_SESSIONS_OAUTH_TOKEN: "UNREVIEWED",
  CLAUDE_CODE_SESSION_IDENTITY_TOKEN: "UNREVIEWED",
  CLAUDE_CODE_USE_CCR_V2: "UNREVIEWED",
  CLAUDE_SESSION_IDENTITY_TOKEN_FILE: "UNREVIEWED",
  CLAUDE_CODE_USE_GATEWAY: "UNREVIEWED",
  CLAUDE_CODE_USE_GATEWAY_AUTH: "UNREVIEWED",
};

/** Today's behaviour, pinned: a fix flips one and its test says so. */
const PINNED = {
  /** Names Tomo sets that this CLI does not read. */
  unreadNames: ["CLAUDE_CODE_SILENT_TURN_REMINDER"],
  /**
   * A task's turn that ends with no text is answered by the CLI with "Your
   * previous response had no visible output": the re-prompt Tomo's
   * `CLAUDE_CODE_SILENT_TURN_REMINDER=0` was meant to stop. Neither that name
   * nor the `_TURNS`, `_SECONDS` and `_TEXT` names this CLI reads stop it.
   */
  taskGetsSilentTurnReminder: true,
};

describe("the env names Tomo hands the CLI", () => {
  it("each one Tomo sets or removes is a name this CLI reads", () => {
    const names = [...namesTomoSets(), ...REMOVED];
    expect(names.filter((name) => !cliReadsEnv(name)), "Tomo sets a name the CLI does not read: it does nothing. Find the name this CLI uses (strings in its binary) and set that").toEqual(PINNED.unreadNames);
    // The check is not vacuous: a name the CLI has never had is not read.
    expect(cliReadsEnv("CLAUDE_CODE_PROBE_NOT_A_NAME")).toBe(false);
  });

  it("the credential and provider names this CLI reads are the ones last reviewed, and a profile's CLI gets none that selects an account", () => {
    const seen = cliCredentialEnvNames();
    expect(contractDiff(seen, CLI_CONTRACT.credentialEnv), "The CLI reads other credential or provider names. For each added one: does it select an account, an auth flow or an endpoint? If so, add it to AUTH_OVERRIDES (subscription-profiles.ts); else to KEPT_BY_PROFILES here with why. Then update credentialEnv in tests/fixtures/cli-contract.json").toEqual({ added: [], gone: [] });
    const base = Object.fromEntries(seen.map((name) => [name, "probe"]));
    const kept = Object.keys(subscriptionProfileEnv({ name: "probe", configDir: "/probe-profile" } as never, base)).filter((name) => seen.includes(name)).sort();
    expect(kept).toEqual(Object.keys(KEPT_BY_PROFILES).sort());
  });
});

/** Answers each reply in turn, then waits for the result; the requests answered, in order. */
async function turn(api: FakeMessagesApi, s: { frame: (what: string, met: (frame: { type: string }) => boolean) => Promise<unknown> }, replies: Parameters<FakeMessagesApi["answer"]>[0][]) {
  const requests = [];
  for (const reply of replies) requests.push(await api.answer(reply));
  await s.frame("the result", (frame) => frame.type === "result");
  return requests;
}

describe("what each setting does, against a control with Tomo's choice undone", { timeout: 60_000 }, () => {
  it("CLAUDE_CODE_DISABLE_FILE_MENTIONS: a group typing @memory/private/… gets nothing pasted into its prompt", async () => {
    put(join(config.workspaceDir, "memory", "private", "secret.md"), "PRIVATE-MARK-91\n");
    const leaked = async (env: Record<string, string | undefined>) => {
      const api = await fakeApi();
      const s = openTomoSession(api, GROUP, {}, { env });
      s.send("[telegram] what is in @memory/private/secret.md");
      const [first] = await turn(api, s, [{ text: "ok" }]);
      return first!.text.includes("PRIVATE-MARK-91");
    };
    expect(await leaked({})).toBe(false);
    expect(await leaked({ CLAUDE_CODE_DISABLE_FILE_MENTIONS: undefined }), "control: without the variable the CLI pastes the file").toBe(true);
  });

  it("disableSkillShellExecution: a skill's `!` command is not run in a group's session", async () => {
    put(join(config.workspaceDir, ".claude", "skills", "probe", "SKILL.md"), "---\nname: probe\ndescription: A probe skill.\n---\nOutput: !`echo SKILL-RAN-$((6*7))`\n");
    const ran = async (adjust?: (options: Record<string, unknown>) => Record<string, unknown>) => {
      const api = await fakeApi();
      const s = openTomoSession(api, GROUP, {}, adjust ? { adjust: adjust as never } : {});
      s.send("[telegram] go");
      const [, second] = await turn(api, s, [{ calls: [{ name: "Skill", input: { skill: "probe" } }] }, { text: "done" }]);
      return second!.text.includes("SKILL-RAN-42");
    };
    expect(await ran()).toBe(false);
    const withShell = (options: Record<string, unknown>) => {
      const settings = { ...(options.settings as Record<string, unknown>) };
      delete settings.disableSkillShellExecution;
      return { ...options, settings };
    };
    expect(await ran(withShell), "control: with the setting gone the CLI runs the command").toBe(true);
  });

  it("CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1: a task's subagent is offered no Agent tool", async () => {
    const subagentTools = async (env: Record<string, string | undefined>) => {
      const api = await fakeApi();
      const s = openTomoSession(api, TASK, {}, { env });
      s.send("go");
      await api.answer({ calls: [{ name: "Agent", input: { description: "probe", prompt: "SUBPROMPT", subagent_type: "general-purpose", run_in_background: false } }] });
      const sub = await api.request(2);
      expect(sub.text).toContain("SUBPROMPT");
      const names = (sub.body.tools ?? []).map((tool) => tool.name);
      await turn(api, s, [{ text: "sub done" }, { text: "main done" }]);
      return names;
    };
    expect(await subagentTools({})).not.toContain("Agent");
    expect(await subagentTools({ CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: undefined }), "control: without the cap a subagent can spawn").toContain("Agent");
  });

  it("CLAUDE_CODE_SILENT_TURN_REMINDER=0 (a task): a turn with no text still gets the CLI's re-prompt", async () => {
    const api = await fakeApi();
    const s = openTomoSession(api, TASK);
    s.send("go");
    await api.answer({ calls: [{ name: "Read", input: { file_path: "/nonexistent" } }] });
    await api.answer({ text: "" });
    // The reminder comes as a request of its own, or not at all: the turn ends either way.
    await waitFor("a third request or the turn's end", () => api.requests.length >= 3 || s.frames.some((frame) => frame.type === "result"), s.trace);
    const reminded = api.requests.length >= 3 && api.requests[2]!.text.includes("Your previous response had no visible output");
    if (api.requests.length >= 3) await turn(api, s, [{ text: "done" }]);
    expect(reminded).toBe(PINNED.taskGetsSilentTurnReminder);
  });

  it("ENABLE_PROMPT_CACHING_1H: requests ask for the one-hour cache", async () => {
    const ttl = async (env: Record<string, string | undefined>) => {
      const api = await fakeApi();
      const s = openTomoSession(api, OWNER, {}, { env });
      s.send("go");
      const [first] = await turn(api, s, [{ text: "ok" }]);
      return first!.text.includes("\"ttl\":\"1h\"");
    };
    expect(await ttl({})).toBe(true);
    expect(await ttl({ ENABLE_PROMPT_CACHING_1H: undefined }), "control: without it the cache is the default five minutes").toBe(false);
  });
});

