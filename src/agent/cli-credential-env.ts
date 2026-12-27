/**
 * The credential-like environment names the bundled Claude CLI reads, each
 * decided once: what a Claude CLI child Tomo starts may inherit of them from
 * the daemon's environment.
 *
 * - `every`: no session's CLI gets it, of any kind (the owner's, a group's, a
 *   task's, a space's, on any account), nor a helper's (the force summarizer,
 *   the memory check), nor a profile's usage read or login.
 * - `profile`: a subscription profile's CLI does not get it; a session on the
 *   default login does. These choose the CLI's account, login or provider,
 *   which the owner may do for the default login and which would put a
 *   profile's conversation on another account.
 * - `pass`: every child gets it, with why.
 *
 * Tomo's own ways to authenticate are the CLI's login (one per profile) and
 * the API key `auth` resolves, which `buildSdkEnv` sets after this table has
 * removed every inherited one (docs/configuration.md, Authentication).
 *
 * tests/cli-probe-env.test.ts fails when the CLI starts reading a credential
 * name that is not here (docs/cli-contract.md, finding 7). A cloud provider's
 * own names (`AWS_*`, `GOOGLE_*`, `AZURE_*`, `CLOUD_ML_REGION`) are not listed:
 * the CLI reads them only under a `CLAUDE_CODE_USE_…` switch, all `profile` or
 * `every` here.
 */

type Scope = "every" | "profile" | "pass";

const API_KEY = "an API key: Tomo's sessions get only the one `auth` resolves";
const ENDPOINT = "moves the API or sign-in host the CLI sends the login to; Tomo's sessions talk to Anthropic directly";
const HOST = "a hand-off from the Claude session, runner or launcher the daemon was started from, never Tomo's own";
const ACCOUNT = "chooses the CLI's account, login or organization";
const PROVIDER_SWITCH = "routes model calls to a cloud provider, with its own credentials";
const PROVIDER_SCOPED = "read only with its provider's CLAUDE_CODE_USE_… switch, which a profile never gets";
const TRANSPORT = "this machine's network (proxy, client certificate), the same for every account; HTTPS is tunnelled through it";
const NOT_INFERENCE = "a side service of the CLI, not the model calls or the login";

export const CLI_CREDENTIAL_ENV: Readonly<Record<string, readonly [Scope, string]>> = {
  ANTHROPIC_API_KEY: ["every", "buildSdkEnv sets it from `auth` when the owner chose an API key"],
  ANTHROPIC_API_KEY_FD: ["every", API_KEY],
  ANTHROPIC_API_KEY_FILE_DESCRIPTOR: ["every", API_KEY],
  CLAUDE_API_KEY: ["every", API_KEY],
  CLAUDE_CODE_API_KEY_FD: ["every", API_KEY],
  CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: ["every", API_KEY],

  ANTHROPIC_BASE_URL: ["every", ENDPOINT],
  CLAUDE_AI_BASE_URL: ["every", ENDPOINT],
  CLAUDE_CODE_API_BASE_URL: ["every", ENDPOINT],
  CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: ["every", "treats a custom ANTHROPIC_BASE_URL as Anthropic's own, and no session keeps one"],
  CLAUDE_CODE_CUSTOM_OAUTH_URL: ["every", ENDPOINT],
  CLAUDE_LOCAL_OAUTH_API_BASE: ["every", ENDPOINT],
  CLAUDE_LOCAL_OAUTH_APPS_BASE: ["every", ENDPOINT],
  CLAUDE_LOCAL_OAUTH_CONSOLE_BASE: ["every", ENDPOINT],
  CLAUDE_CODE_USE_GATEWAY: ["every", "an inference gateway, which needs ANTHROPIC_BASE_URL, and no session keeps one"],
  CLAUDE_CODE_USE_GATEWAY_AUTH: ["every", "an inference gateway, which needs ANTHROPIC_BASE_URL, and no session keeps one"],

  ANTHROPIC_ENVIRONMENT_KEY: ["every", HOST],
  ANTHROPIC_WORK_SECRET: ["every", HOST],
  CLAUDE_BG_SESSION_CREDENTIAL: ["every", HOST],
  CLAUDE_CODE_ACCOUNT_TAGGED_ID: ["every", HOST],
  CLAUDE_CODE_ACCOUNT_UUID: ["every", HOST],
  CLAUDE_CODE_ARTIFACTS_API_TOKEN: ["every", "a token for the CLI's artifact service, which no Tomo session uses"],
  CLAUDE_CODE_BRIDGE_OWNER_ACCOUNT_UUID: ["every", HOST],
  CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR: ["every", HOST],
  CLAUDE_CODE_HFI_BEARER_TOKEN: ["every", HOST],
  CLAUDE_CODE_HOST_AUTH_ENV_VAR: ["every", HOST],
  CLAUDE_CODE_HOST_GATEWAY_KEY_HELPER: ["every", HOST],
  CLAUDE_CODE_LAUNCHER_RUNS_API_KEY_HELPER: ["every", HOST],
  CLAUDE_CODE_MESSAGING_TOKEN: ["every", HOST],
  CLAUDE_CODE_ORGANIZATION_UUID: ["every", HOST],
  CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: ["every", HOST],
  CLAUDE_CODE_REMOTE_SESSION_ID: ["every", HOST],
  CLAUDE_CODE_SESSION_ACCESS_TOKEN: ["every", HOST],
  CLAUDE_CODE_SESSIONS_OAUTH_TOKEN: ["every", HOST],
  CLAUDE_CODE_SESSION_IDENTITY_TOKEN: ["every", HOST],
  CLAUDE_CODE_USE_CCR_V2: ["every", HOST],
  CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR: ["every", HOST],
  CLAUDE_RUNNER_ACCOUNT_ID: ["every", HOST],
  CLAUDE_SESSION_IDENTITY_TOKEN_FILE: ["every", HOST],
  CLAUDE_SESSION_INGRESS_TOKEN_FILE: ["every", HOST],
  CLAUDE_TRUSTED_DEVICE_TOKEN: ["every", HOST],

  ANTHROPIC_AUTH_TOKEN: ["profile", ACCOUNT],
  ANTHROPIC_CUSTOM_HEADERS: ["profile", ACCOUNT],
  ANTHROPIC_FEDERATION_RULE_ID: ["profile", ACCOUNT],
  ANTHROPIC_IDENTITY_TOKEN: ["profile", `${ACCOUNT}: with ANTHROPIC_FEDERATION_RULE_ID it signs the CLI in by OIDC federation`],
  ANTHROPIC_IDENTITY_TOKEN_FILE: ["profile", `${ACCOUNT}: with ANTHROPIC_FEDERATION_RULE_ID it signs the CLI in by OIDC federation`],
  ANTHROPIC_ORGANIZATION_ID: ["profile", ACCOUNT],
  ANTHROPIC_PROFILE: ["profile", ACCOUNT],
  ANTHROPIC_SERVICE_ACCOUNT_ID: ["profile", ACCOUNT],
  ANTHROPIC_WORKSPACE_ID: ["profile", ACCOUNT],
  CLAUDE_CODE_OAUTH_REFRESH_TOKEN: ["profile", ACCOUNT],
  CLAUDE_CODE_OAUTH_SCOPES: ["profile", ACCOUNT],
  CLAUDE_CODE_OAUTH_TOKEN: ["profile", ACCOUNT],
  CLAUDE_CODE_OAUTH_TOKEN_FD: ["profile", ACCOUNT],
  CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: ["profile", ACCOUNT],
  CLAUDE_CODE_USE_ANTHROPIC_AWS: ["profile", PROVIDER_SWITCH],
  CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: ["profile", PROVIDER_SWITCH],
  CLAUDE_CODE_USE_BEDROCK: ["profile", PROVIDER_SWITCH],
  CLAUDE_CODE_USE_FOUNDRY: ["profile", PROVIDER_SWITCH],
  CLAUDE_CODE_USE_MANTLE: ["profile", PROVIDER_SWITCH],
  CLAUDE_CODE_USE_VERTEX: ["profile", PROVIDER_SWITCH],

  ANTHROPIC_AWS_API_KEY: ["pass", PROVIDER_SCOPED],
  ANTHROPIC_AWS_BASE_URL: ["pass", PROVIDER_SCOPED],
  ANTHROPIC_AWS_WORKSPACE_ID: ["pass", PROVIDER_SCOPED],
  ANTHROPIC_BEDROCK_BASE_URL: ["pass", PROVIDER_SCOPED],
  ANTHROPIC_BEDROCK_MANTLE_BASE_URL: ["pass", PROVIDER_SCOPED],
  ANTHROPIC_FOUNDRY_API_KEY: ["pass", PROVIDER_SCOPED],
  ANTHROPIC_FOUNDRY_AUTH_TOKEN: ["pass", PROVIDER_SCOPED],
  ANTHROPIC_FOUNDRY_BASE_URL: ["pass", PROVIDER_SCOPED],
  ANTHROPIC_GOOGLE_CLOUD_BASE_URL: ["pass", PROVIDER_SCOPED],
  ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID: ["pass", PROVIDER_SCOPED],
  ANTHROPIC_VERTEX_BASE_URL: ["pass", PROVIDER_SCOPED],
  ANTHROPIC_VERTEX_PROJECT_ID: ["pass", PROVIDER_SCOPED],
  CLAUDE_BRIDGE_BASE_URL: ["pass", NOT_INFERENCE],
  CLAUDE_BRIDGE_OAUTH_TOKEN: ["pass", NOT_INFERENCE],
  CLAUDE_CODE_ARTIFACTS_API_BASE_URL: ["pass", NOT_INFERENCE],
  CLAUDE_CODE_ARTIFACT_ASSET_BASE_URL: ["pass", NOT_INFERENCE],
  CLAUDE_CODE_ARTIFACT_LIVE_BASE_URL: ["pass", NOT_INFERENCE],
  CLAUDE_CODE_ARTIFACT_SYNC_BASE_URL: ["pass", NOT_INFERENCE],
  CLAUDE_CODE_ARTIFACT_VIEWER_BASE_URL: ["pass", NOT_INFERENCE],
  CLAUDE_CODE_GB_BASE_URL: ["pass", NOT_INFERENCE],
  CLAUDE_CODE_MEMORY_API_BASE_URL: ["pass", NOT_INFERENCE],
  CLAUDE_RUNNER_API_BASE_URL: ["pass", "a self-hosted runner's API, not this CLI's model calls"],
  CLAUDE_CODE_SKIP_PROFILE: ["pass", "a startup switch, not a credential"],
  CLAUDE_CODE_STOP_ON_UNUSABLE_PROFILE: ["pass", "a startup switch, not a credential"],
  CLAUDE_CODE_USE_COWORK_PLUGINS: ["pass", "a feature switch, not a provider"],
  CLAUDE_CODE_USE_NATIVE_FILE_SEARCH: ["pass", "a feature switch, not a provider"],
  CLAUDE_CODE_USE_POWERSHELL_TOOL: ["pass", "a feature switch, not a provider"],
  CLAUDE_CODE_CLIENT_CERT: ["pass", TRANSPORT],
  CLAUDE_CODE_CLIENT_KEY: ["pass", TRANSPORT],
  CLAUDE_CODE_HTTPS_PROXY: ["pass", TRANSPORT],
  CLAUDE_CODE_HTTP_PROXY: ["pass", TRANSPORT],
  CLAUDE_CODE_PROXY_URL: ["pass", TRANSPORT],
  HTTPS_PROXY: ["pass", TRANSPORT],
  HTTP_PROXY: ["pass", TRANSPORT],
  NO_PROXY: ["pass", TRANSPORT],
  NODE_EXTRA_CA_CERTS: ["pass", TRANSPORT],
};

const removedFrom = (scopes: readonly Scope[]): readonly string[] =>
  Object.entries(CLI_CREDENTIAL_ENV).filter(([, [scope]]) => scopes.includes(scope)).map(([name]) => name);

const FROM_EVERY_CLI = removedFrom(["every"]);
const FROM_PROFILES = removedFrom(["every", "profile"]);

/** `env` (in place) without what no Claude CLI child inherits; for a subscription profile's CLI, also without what chooses another account. */
export function withoutCredentialEnv(env: NodeJS.ProcessEnv, child: "any" | "profile"): NodeJS.ProcessEnv {
  for (const name of child === "profile" ? FROM_PROFILES : FROM_EVERY_CLI) delete env[name];
  return env;
}
