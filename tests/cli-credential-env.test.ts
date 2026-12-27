import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { parseAnthropicAuthConfig } from "../src/auth.js";
import { buildSdkEnv } from "../src/agent/sdk-options.js";
import { subscriptionProfileEnv } from "../src/agent/subscription-profiles.js";
import { CLI_CREDENTIAL_ENV } from "../src/agent/cli-credential-env.js";
import { claudeLoginEnv } from "../src/agent/claude-login.js";

// What a Claude CLI child inherits of the credential names in the daemon's
// environment, per child (docs/cli-contract.md, finding 7). The names are
// written out here, not read from the table, so a change to the table shows.

/** No CLI child gets these. */
const STRIPPED_FROM_EVERY_CLI = [
  // API keys, a bearer token, request headers, token descriptors: a session gets only the key `auth` resolves.
  "ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY_FD", "ANTHROPIC_API_KEY_FILE_DESCRIPTOR", "CLAUDE_API_KEY",
  "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_API_KEY_FD", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_OAUTH_TOKEN_FD",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  // The API's and the sign-in's hosts, the model sockets, gateways.
  "ANTHROPIC_BASE_URL", "ANTHROPIC_UNIX_SOCKET", "CLAUDE_AI_AUTHORIZE_URL", "CLAUDE_AI_BASE_URL",
  "CLAUDE_CODE_API_BASE_URL", "CLAUDE_CODE_CUSTOM_OAUTH_URL", "CLAUDE_CODE_DESIGN_OAUTH_CLIENT_ID",
  "CLAUDE_CODE_OAUTH_CLIENT_ID", "CLAUDE_CODE_RUNNER_MODEL_SOCKET", "CLAUDE_LOCAL_OAUTH_API_BASE",
  "CLAUDE_LOCAL_OAUTH_APPS_BASE", "CLAUDE_LOCAL_OAUTH_CONSOLE_BASE", "USE_LOCAL_OAUTH", "USE_STAGING_OAUTH",
  "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL", "CLAUDE_CODE_USE_GATEWAY", "CLAUDE_CODE_USE_GATEWAY_AUTH",
  "CLAUDE_CODE_HOST_GATEWAY", "CLAUDE_GATEWAY_IDP_CONNECT_BY_HOSTNAME", "CLAUDE_GATEWAY_KEY_EXCHANGES",
  // The CLI's side services, and their tokens.
  "CLAUDE_BRIDGE_BASE_URL", "CLAUDE_CODE_ARTIFACTS_API_BASE_URL", "CLAUDE_CODE_ARTIFACT_ASSET_BASE_URL",
  "CLAUDE_CODE_ARTIFACT_LIVE_BASE_URL", "CLAUDE_CODE_ARTIFACT_SYNC_BASE_URL", "CLAUDE_CODE_ARTIFACT_VIEWER_BASE_URL",
  "CLAUDE_CODE_CLIENT_DATA_URL", "CLAUDE_CODE_DEV_RAW_CHANGELOG_URL", "CLAUDE_CODE_GB_BASE_URL",
  "CLAUDE_CODE_MARKETPLACE_URL", "CLAUDE_CODE_MCP_SERVER_URL", "CLAUDE_CODE_MEMORY_API_BASE_URL",
  "CLAUDE_CODE_MODEL_CATALOG_URL", "CLAUDE_CODE_PLUGIN_ARCHIVE_URL", "CLAUDE_PACKAGE_INDEX_URL",
  "CLAUDE_REMOTE_TOOLS_BRIDGE_URL", "VOICE_STREAM_BASE_URL", "CLAUDE_BRIDGE_OAUTH_TOKEN",
  "CLAUDE_CODE_ARTIFACTS_API_TOKEN", "CLAUDE_CODE_MCP_SERVE_AUTH_TOKEN", "CLAUDE_CODE_MEMORY_API_TOKEN",
  "CLAUDE_CODE_SLACK_TAG_TOKEN", "CLAUDE_CODE_MARL_SORREL", "MCP_CLIENT_SECRET",
  // Hand-offs from the Claude session, launcher or host the daemon was started from.
  "ANTHROPIC_ENVIRONMENT_ID", "ANTHROPIC_ENVIRONMENT_KEY", "ENVIRONMENT_SERVICE_KEY", "ANTHROPIC_SESSION_ID",
  "ANTHROPIC_WORK_ID", "ANTHROPIC_WORK_SECRET", "CLAUDE_BG_AUTH_SNAPSHOT_PATH", "CLAUDE_BG_CLAIM_AUTH",
  "CLAUDE_BG_PTY_AUTH", "CLAUDE_BG_RV_AUTH", "CLAUDE_BG_SESSION_CREDENTIAL", "CLAUDE_BG_SOCKET_TOKENS_PATH",
  "CLAUDE_BRIDGE_REATTACH_OWNER_ACCT", "CLAUDE_BRIDGE_REATTACH_OWNER_ORG", "CLAUDE_BRIDGE_SESSION_INGRESS_URL",
  "CLAUDE_CODE_BLANK_LAUNCH_ENV", "CLAUDE_CODE_ACCOUNT_TAGGED_ID", "CLAUDE_CODE_ACCOUNT_UUID",
  "CLAUDE_CODE_BRIDGE_OWNER_ACCOUNT_UUID", "CLAUDE_CODE_BRIDGE_OWNER_ORG_UUID", "CLAUDE_CODE_BRIDGE_SESSION_ID",
  "CLAUDE_CODE_CLOUD_SESSION_ID", "CLAUDE_CODE_DISABLE_LAUNCHER_SIGN_IN", "CLAUDE_CODE_DISABLE_STARTUP_TOKEN_ASK",
  "CLAUDE_CODE_EXTRA_BODY", "CLAUDE_CODE_EXTRA_METADATA", "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_HFI_BEARER_TOKEN", "CLAUDE_CODE_HOST_AUTH_ENV_VAR", "CLAUDE_CODE_HOST_AUTH_ASK_AT_START",
  "CLAUDE_CODE_HOST_AUTH_REFRESH_TIMEOUT_MS", "CLAUDE_CODE_HOST_AUTH_WAIT", "CLAUDE_CODE_HOST_CREDS_FILE",
  "CLAUDE_CODE_HOST_GATEWAY_KEY_HELPER", "CLAUDE_CODE_HOST_KEEPS_ROUTE", "CLAUDE_CODE_HOST_ROUTES_TO_PROVIDER",
  "CLAUDE_CODE_HOST_SESSION_ID", "CLAUDE_CODE_LAUNCHER_RUNS_API_KEY_HELPER", "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_PROXY_AUTHENTICATE", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_ORGANIZATION_UUID",
  "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "CLAUDE_CODE_REMOTE_SDK_URL", "CLAUDE_CODE_REMOTE_SESSION_ID",
  "CLAUDE_CODE_REMOTE_SESSION_UUID", "CLAUDE_CODE_REMOTE_SLACK_THREAD_URL", "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH",
  "CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH", "CLAUDE_CODE_SDK_HAS_QUIET_SESSIONS_ASK",
  "CLAUDE_CODE_SDK_HAS_SESSIONS_OAUTH_REFRESH", "CLAUDE_CODE_SESSION_ACCESS_TOKEN", "CLAUDE_CODE_SESSIONS_OAUTH_TOKEN",
  "CLAUDE_CODE_SESSION_IDENTITY_TOKEN", "CLAUDE_CODE_USE_CCR_V2", "CLAUDE_CODE_USER_DELEGATED_SESSION_DIRECT_API",
  "CLAUDE_CODE_USER_EMAIL", "CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR", "CLAUDE_SESSION_ID",
  "CLAUDE_SESSION_IDENTITY_TOKEN_FILE", "CLAUDE_SESSION_INGRESS_TOKEN_FILE", "CLAUDE_TRUSTED_DEVICE_TOKEN",
  // A runner's or a cloud session's own.
  "CCR_AGENT_PROXY_CA_CERT_B64", "AGENT_PROXY_AUTH_TOKEN", "CCR_AGENT_PROXY_STANDALONE_URL",
  "CCR_AGENT_PROXY_TOKEN_FILE_DESCRIPTOR", "CCR_CHECKPOINT_URL", "CCR_OAUTH_TOKEN_FILE", "CCR_SESSION_ACCOUNT_EMAIL",
  "CCR_SESSION_PROFILE", "CLAUDE_CODE_CCR_WORKER_SOCKET", "CLAUDE_CODE_RUNNER_MODEL_BETAS",
  "CLAUDE_RUNNER_ACCOUNT_EMAIL", "CLAUDE_RUNNER_ACCOUNT_ID", "CLAUDE_RUNNER_API_BASE_URL",
  "CLAUDE_RUNNER_GIT_MOUNT_URL", "CLAUDE_RUNNER_PRIMARY_REPO_URL", "CLAUDE_RUNNER_REPO_URL",
  "CLAUDE_RUNNER_SESSION_ID", "CLAUDE_RUNNER_SESSION_UUID", "SELF_HOSTED_RUNNER_AGENT_PROXY_URL",
  "SELF_HOSTED_RUNNER_DEBUG_TOKEN_DIR", "SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET",
  "SELF_HOSTED_RUNNER_HIDE_TOKEN_FROM_SANDBOX", "SELF_HOSTED_RUNNER_LOCK_TO_ACCOUNT",
  "SELF_HOSTED_RUNNER_NO_AGENT_PROXY_SESSION_TOKENS", "SELF_HOSTED_RUNNER_POOL_SECRET",
  "SELF_HOSTED_RUNNER_PROXY_AUTHORIZATION_COMMAND", "SELF_HOSTED_RUNNER_PROXY_AUTHORIZATION_FILE",
  "SELF_HOSTED_RUNNER_SESSION_IDENTITY_TOKEN",
];

/** A profile's CLI does not get these; a session on the default login does. */
const STRIPPED_FROM_PROFILES_ONLY = [
  "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_IDENTITY_TOKEN", "ANTHROPIC_IDENTITY_TOKEN_FILE", "ANTHROPIC_ORGANIZATION_ID", "ANTHROPIC_PROFILE", "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_WORKSPACE_ID", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_OAUTH_SCOPES", "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_FEDERATION_CACHE_DIR", "CLAUDE_CODE_RATE_LIMIT_TIER", "CLAUDE_CODE_SUBSCRIPTION_TYPE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_VERTEX",
];

/** Every child gets these: transport, provider-scoped names, switches. */
const PASSED = [
  "ANTHROPIC_AWS_API_KEY", "ANTHROPIC_AWS_BASE_URL", "ANTHROPIC_AWS_WORKSPACE_ID", "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_BEDROCK_MANTLE_BASE_URL", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "ANTHROPIC_FOUNDRY_BASE_URL", "ANTHROPIC_GOOGLE_CLOUD_BASE_URL", "ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID",
  "ANTHROPIC_VERTEX_BASE_URL", "ANTHROPIC_VERTEX_PROJECT_ID", "CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH",
  "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH", "CLAUDE_CODE_SKIP_AWS_CRED_CACHE", "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH", "CLAUDE_CODE_SKIP_MANTLE_AUTH", "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_SKIP_PROFILE", "CLAUDE_CODE_STOP_ON_UNUSABLE_PROFILE", "CLAUDE_CODE_DISABLE_NESTED_SESSION_ID",
  "CLAUDE_CODE_MCP_APPS_NO_TOOL_ROUTE", "CLAUDE_CODE_USE_COWORK_PLUGINS", "CLAUDE_CODE_USE_NATIVE_FILE_SEARCH",
  "CLAUDE_CODE_USE_POWERSHELL_TOOL", "CLAUDE_CODE_CERT_STORE", "CLAUDE_CODE_CLIENT_CERT", "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE", "CLAUDE_CODE_ENABLE_PROXY_AUTH_HELPER", "CLAUDE_CODE_HTTPS_PROXY",
  "CLAUDE_CODE_HTTP_PROXY", "CLAUDE_CODE_PROXY_URL", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS",
];

const PROFILE = { name: "probe", configDir: "/probe-profile" };
const ALL = [...STRIPPED_FROM_EVERY_CLI, ...STRIPPED_FROM_PROFILES_ONLY, ...PASSED];

/** Every CLI child that runs a conversation (or the memory check, the summarizer): the ones `auth` decides the key of. */
const SESSIONS: Array<[string, () => NodeJS.ProcessEnv, "default" | "profile"]> = [
  ["the owner's session", () => buildSdkEnv({ disableAutoCompact: true, model: "claude-sonnet-5", sessionKey: "dm:owner" }), "default"],
  ["a group's session", () => buildSdkEnv({ disableAutoCompact: true, model: "claude-sonnet-5", sessionKey: "telegram:-100123", groupSteered: true, cliTempDir: "/probe-temp" }), "default"],
  ["a task", () => buildSdkEnv({ disableAutoCompact: false, model: "claude-sonnet-5", sessionKey: "task:t1", unattended: true }), "default"],
  ["a space", () => buildSdkEnv({ disableAutoCompact: false, model: "claude-sonnet-5", sessionKey: "space:s1", groupSteered: true }), "default"],
  ["a session with nothing of its own to wire", () => buildSdkEnv({ disableAutoCompact: false, model: "claude-sonnet-5" }), "default"],
  ["the memory check and the force summarizer", () => buildSdkEnv({ disableAutoCompact: true, model: "claude-sonnet-5" }), "default"],
  ["the owner's session on a profile", () => buildSdkEnv({ disableAutoCompact: true, model: "claude-sonnet-5", sessionKey: "dm:owner", subscriptionProfile: PROFILE }), "profile"],
  ["a group's session on a profile", () => buildSdkEnv({ disableAutoCompact: true, model: "claude-sonnet-5", sessionKey: "telegram:-100123", groupSteered: true, subscriptionProfile: PROFILE }), "profile"],
  ["the force summarizer on a profile", () => buildSdkEnv({ disableAutoCompact: true, model: "claude-sonnet-5", subscriptionProfile: PROFILE }), "profile"],
];

/** Every CLI child Tomo builds an env for, by what it is. */
const CHILDREN: Array<[string, () => NodeJS.ProcessEnv, "default" | "profile"]> = [
  ...SESSIONS,
  ["chat /login, on the default login", () => claudeLoginEnv(), "default"],
  ["a profile's usage read and login", () => subscriptionProfileEnv(PROFILE), "profile"],
];

let auth: typeof config.auth;
beforeEach(() => {
  auth = config.auth;
  config.auth = { method: "subscription", apiKey: null, apiKeySource: null, error: null };
  for (const name of ALL) vi.stubEnv(name, `inherited-${name}`);
});
afterEach(() => {
  config.auth = auth;
  vi.unstubAllEnvs();
});

describe("credential names in the daemon's environment, per CLI child", () => {
  it.each(CHILDREN)("%s", (_what, build, login) => {
    const env = build();
    const kept = ALL.filter((name) => env[name] === `inherited-${name}`);
    expect(kept).toEqual(login === "profile" ? PASSED : [...STRIPPED_FROM_PROFILES_ONLY, ...PASSED]);
    expect(STRIPPED_FROM_EVERY_CLI.filter((name) => env[name] !== undefined)).toEqual([]);
  });

  it("an API key the owner chose is the one the session gets, whatever key or token the daemon inherited", () => {
    config.auth = { method: "api-key", apiKey: "sk-ant-owner-key", apiKeySource: "config", error: null };
    for (const build of [
      () => buildSdkEnv({ disableAutoCompact: true, model: "claude-sonnet-5", sessionKey: "dm:owner" }),
      () => buildSdkEnv({ disableAutoCompact: true, model: "claude-sonnet-5", sessionKey: "dm:owner", subscriptionProfile: PROFILE }),
      () => buildSdkEnv({ disableAutoCompact: false, model: "claude-sonnet-5" }),
    ]) {
      const env = build();
      expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-owner-key");
      expect(STRIPPED_FROM_EVERY_CLI.filter((name) => name !== "ANTHROPIC_API_KEY" && env[name] !== undefined)).toEqual([]);
    }
  });

  // `auth` as config.json and the daemon's ANTHROPIC_API_KEY resolve it
  // (docs/configuration.md, Authentication): a key reaches a session only
  // when the method is api-key. A key left in config.json under the
  // subscription login must not bill conversations to the API.
  it.each([
    { what: "subscription login with a key still stored", raw: { method: "subscription", apiKey: "sk-ant-stored" }, daemonKey: undefined, key: undefined },
    { what: "subscription profiles with a key still stored", raw: { method: "subscription", apiKey: "sk-ant-stored", profiles: [PROFILE, { name: "other", configDir: "/other-profile" }] }, daemonKey: undefined, key: undefined },
    { what: "an unknown method with a key stored (read as the subscription login)", raw: { method: "bogus", apiKey: "sk-ant-stored" }, daemonKey: undefined, key: undefined },
    { what: "api-key with a key", raw: { method: "api-key", apiKey: "sk-ant-stored" }, daemonKey: undefined, key: "sk-ant-stored" },
    { what: "a stored key and no method", raw: { apiKey: "sk-ant-stored" }, daemonKey: undefined, key: "sk-ant-stored" },
    { what: "api-key with no key anywhere", raw: { method: "api-key" }, daemonKey: undefined, key: undefined },
    { what: "the daemon's ANTHROPIC_API_KEY over the subscription login", raw: { method: "subscription", apiKey: "sk-ant-stored" }, daemonKey: "sk-ant-daemon", key: "sk-ant-daemon" },
    { what: "the daemon's ANTHROPIC_API_KEY over subscription profiles", raw: { method: "subscription", profiles: [PROFILE, { name: "other", configDir: "/other-profile" }] }, daemonKey: "sk-ant-daemon", key: "sk-ant-daemon" },
    { what: "the daemon's ANTHROPIC_API_KEY over a stored key", raw: { method: "api-key", apiKey: "sk-ant-stored" }, daemonKey: "sk-ant-daemon", key: "sk-ant-daemon" },
  ])("the API key every session gets: $what", ({ raw, daemonKey, key }) => {
    vi.stubEnv("ANTHROPIC_API_KEY", daemonKey);
    config.auth = parseAnthropicAuthConfig(raw);
    const got = SESSIONS.map(([what, build]) => [what, build().ANTHROPIC_API_KEY]);
    expect(got).toEqual(SESSIONS.map(([what]) => [what, key]));
  });

  it("the daemon's own environment is never written to", () => {
    const before = JSON.stringify(process.env);
    for (const [, build] of CHILDREN) build();
    expect(JSON.stringify(process.env)).toBe(before);
  });

  it("the table says the same as these lists, and decides each name once", () => {
    const scope = (name: string) => CLI_CREDENTIAL_ENV[name]?.[0];
    expect(STRIPPED_FROM_EVERY_CLI.filter((name) => scope(name) !== "every")).toEqual([]);
    expect(STRIPPED_FROM_PROFILES_ONLY.filter((name) => scope(name) !== "profile")).toEqual([]);
    expect(PASSED.filter((name) => scope(name) !== "pass")).toEqual([]);
    expect(Object.keys(CLI_CREDENTIAL_ENV).filter((name) => !ALL.includes(name))).toEqual([]);
    expect(Object.values(CLI_CREDENTIAL_ENV).filter(([, why]) => why.trim() === "")).toEqual([]);
  });
});
