/**
 * The credential-like environment names the bundled Claude CLI reads, each
 * decided once: what a Claude CLI child Tomo starts may inherit of them from
 * the daemon's environment.
 *
 * - `every`: no session's CLI gets it, of any kind (the owner's, a group's, a
 *   task's, a space's, on any account), nor a helper's (the force summarizer,
 *   the memory check), nor a usage read, nor a login the daemon starts (chat
 *   `/login` and its check, `tomo login --profile`). `tomo login` for the
 *   default login runs in the owner's own terminal, with that terminal's
 *   environment, and is left alone.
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
 * name that is not here (docs/cli-contract.md, finding 7). It finds them by
 * their shape in the CLI's binary (tests/helpers/cli-binary.ts), and holds
 * this table to the SDK's own list of the CLI's credential names. A name with
 * neither, or that the binary glues to the next one, is seen by neither:
 * `CLAUDE_CODE_MARL_SORREL` and `VOICE_STREAM_BASE_URL` are from the SDK's
 * other lists, `SELF_HOSTED_RUNNER_SESSION_IDENTITY_TOKEN` from reading the binary.
 *
 * A cloud provider's own names (`AWS_*`, `GOOGLE_*`, `AZURE_*`,
 * `CLOUD_ML_REGION`) are not listed: the CLI reads them only under a
 * `CLAUDE_CODE_USE_…` switch, all `profile` or `every` here.
 */

type Scope = "every" | "profile" | "pass";

const API_KEY = "an API key: Tomo's sessions get only the one `auth` resolves";
const BEARER = "replaces the login on every request (a bearer token, or headers that can carry one): Tomo's sessions sign in with the CLI's login or the key `auth` resolves";
const DESCRIPTOR = "a file descriptor number, which no child Tomo spawns has open (the SDK passes none): the CLI ends at start";
const ENDPOINT = "moves the API or sign-in host the CLI sends the login to; Tomo's sessions talk to Anthropic directly";
const MODEL_SOCKET = "sends the CLI's model calls, with the login as the bearer, to a local socket instead of the API";
const SERVICE = "moves a service the CLI fetches from, reports to or sends a token to (flags, artifacts, memory, plugins, models, remote control); Tomo sets none, and what one serves steers the CLI";
const HOST = "a hand-off from the Claude session, runner or launcher the daemon was started from, never Tomo's own";
const RUNNER = "a self-hosted runner's or cloud session's own, which the daemon is not";
const SERVICE_TOKEN = "a token for a CLI service no Tomo session uses";
const GATEWAY = "an inference gateway, which needs ANTHROPIC_BASE_URL, and no session keeps one";
const ACCOUNT = "chooses the CLI's account, login or organization";
const PROVIDER_SWITCH = "routes model calls to a cloud provider, with its own credentials";
const PROVIDER_SCOPED = "read only with its provider's CLAUDE_CODE_USE_… switch, which a profile never gets";
const TRANSPORT = "this machine's network (proxy, client certificate, TLS trust), the same for every account; HTTPS is tunnelled through it";
const SWITCH = "a feature switch, not a credential";

export const CLI_CREDENTIAL_ENV: Readonly<Record<string, readonly [Scope, string]>> = {
  ANTHROPIC_API_KEY: ["every", "buildSdkEnv sets it from `auth` when the owner chose an API key"],
  ANTHROPIC_API_KEY_FD: ["every", API_KEY],
  ANTHROPIC_API_KEY_FILE_DESCRIPTOR: ["every", API_KEY],
  CLAUDE_API_KEY: ["every", API_KEY],
  ANTHROPIC_AUTH_TOKEN: ["every", BEARER],
  ANTHROPIC_CUSTOM_HEADERS: ["every", BEARER],
  CLAUDE_CODE_API_KEY_FD: ["every", API_KEY],
  CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: ["every", API_KEY],
  CLAUDE_CODE_OAUTH_TOKEN_FD: ["every", DESCRIPTOR],
  CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: ["every", DESCRIPTOR],

  ANTHROPIC_BASE_URL: ["every", ENDPOINT],
  ANTHROPIC_UNIX_SOCKET: ["every", MODEL_SOCKET],
  CLAUDE_AI_AUTHORIZE_URL: ["every", ENDPOINT],
  CLAUDE_AI_BASE_URL: ["every", ENDPOINT],
  CLAUDE_CODE_API_BASE_URL: ["every", ENDPOINT],
  CLAUDE_CODE_CUSTOM_OAUTH_URL: ["every", ENDPOINT],
  CLAUDE_CODE_DESIGN_OAUTH_CLIENT_ID: ["every", "the OAuth client the CLI signs in and refreshes as; Tomo's sessions use the CLI's own"],
  CLAUDE_CODE_OAUTH_CLIENT_ID: ["every", "the OAuth client the CLI signs in and refreshes as; Tomo's sessions use the CLI's own"],
  CLAUDE_CODE_RUNNER_MODEL_SOCKET: ["every", MODEL_SOCKET],
  CLAUDE_LOCAL_OAUTH_API_BASE: ["every", ENDPOINT],
  CLAUDE_LOCAL_OAUTH_APPS_BASE: ["every", ENDPOINT],
  CLAUDE_LOCAL_OAUTH_CONSOLE_BASE: ["every", ENDPOINT],
  USE_LOCAL_OAUTH: ["every", ENDPOINT],
  USE_STAGING_OAUTH: ["every", ENDPOINT],
  _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: ["every", "treats a custom ANTHROPIC_BASE_URL as Anthropic's own, and no session keeps one"],
  CLAUDE_CODE_USE_GATEWAY: ["every", GATEWAY],
  CLAUDE_CODE_USE_GATEWAY_AUTH: ["every", GATEWAY],
  CLAUDE_CODE_HOST_GATEWAY: ["every", GATEWAY],
  CLAUDE_GATEWAY_IDP_CONNECT_BY_HOSTNAME: ["every", GATEWAY],
  CLAUDE_GATEWAY_KEY_EXCHANGES: ["every", GATEWAY],

  CLAUDE_BRIDGE_BASE_URL: ["every", SERVICE],
  CLAUDE_CODE_ARTIFACTS_API_BASE_URL: ["every", SERVICE],
  CLAUDE_CODE_ARTIFACT_ASSET_BASE_URL: ["every", SERVICE],
  CLAUDE_CODE_ARTIFACT_LIVE_BASE_URL: ["every", SERVICE],
  CLAUDE_CODE_ARTIFACT_SYNC_BASE_URL: ["every", SERVICE],
  CLAUDE_CODE_ARTIFACT_VIEWER_BASE_URL: ["every", SERVICE],
  CLAUDE_CODE_CLIENT_DATA_URL: ["every", SERVICE],
  CLAUDE_CODE_DEV_RAW_CHANGELOG_URL: ["every", SERVICE],
  CLAUDE_CODE_GB_BASE_URL: ["every", SERVICE],
  CLAUDE_CODE_MARKETPLACE_URL: ["every", SERVICE],
  CLAUDE_CODE_MCP_SERVER_URL: ["every", SERVICE],
  CLAUDE_CODE_MEMORY_API_BASE_URL: ["every", SERVICE],
  CLAUDE_CODE_MODEL_CATALOG_URL: ["every", SERVICE],
  CLAUDE_CODE_PLUGIN_ARCHIVE_URL: ["every", SERVICE],
  CLAUDE_PACKAGE_INDEX_URL: ["every", SERVICE],
  CLAUDE_REMOTE_TOOLS_BRIDGE_URL: ["every", SERVICE],
  VOICE_STREAM_BASE_URL: ["every", SERVICE],

  CLAUDE_BRIDGE_OAUTH_TOKEN: ["every", SERVICE_TOKEN],
  CLAUDE_CODE_ARTIFACTS_API_TOKEN: ["every", SERVICE_TOKEN],
  CLAUDE_CODE_MCP_SERVE_AUTH_TOKEN: ["every", SERVICE_TOKEN],
  CLAUDE_CODE_MEMORY_API_TOKEN: ["every", SERVICE_TOKEN],
  CLAUDE_CODE_SLACK_TAG_TOKEN: ["every", SERVICE_TOKEN],
  CLAUDE_CODE_MARL_SORREL: ["every", "among the CLI's tokens in the SDK's own list; what it holds is not documented"],
  MCP_CLIENT_SECRET: ["every", "an MCP server's OAuth client secret for `claude mcp add`; Tomo signs in to MCP servers itself (src/mcp/oauth.ts) and hands the CLI headers"],

  ANTHROPIC_ENVIRONMENT_ID: ["every", HOST],
  ANTHROPIC_ENVIRONMENT_KEY: ["every", HOST],
  ENVIRONMENT_SERVICE_KEY: ["every", HOST],
  ANTHROPIC_SESSION_ID: ["every", HOST],
  ANTHROPIC_WORK_ID: ["every", HOST],
  ANTHROPIC_WORK_SECRET: ["every", HOST],
  CLAUDE_BG_AUTH_SNAPSHOT_PATH: ["every", HOST],
  CLAUDE_BG_CLAIM_AUTH: ["every", HOST],
  CLAUDE_BG_PTY_AUTH: ["every", HOST],
  CLAUDE_BG_RV_AUTH: ["every", HOST],
  CLAUDE_BG_SESSION_CREDENTIAL: ["every", HOST],
  CLAUDE_BG_SOCKET_TOKENS_PATH: ["every", HOST],
  CLAUDE_BRIDGE_REATTACH_OWNER_ACCT: ["every", HOST],
  CLAUDE_BRIDGE_REATTACH_OWNER_ORG: ["every", HOST],
  CLAUDE_BRIDGE_SESSION_INGRESS_URL: ["every", HOST],
  CLAUDE_CODE_BLANK_LAUNCH_ENV: ["every", HOST],
  CLAUDE_CODE_ACCOUNT_TAGGED_ID: ["every", HOST],
  CLAUDE_CODE_ACCOUNT_UUID: ["every", HOST],
  CLAUDE_CODE_BRIDGE_OWNER_ACCOUNT_UUID: ["every", HOST],
  CLAUDE_CODE_BRIDGE_OWNER_ORG_UUID: ["every", HOST],
  CLAUDE_CODE_BRIDGE_SESSION_ID: ["every", HOST],
  CLAUDE_CODE_CLOUD_SESSION_ID: ["every", HOST],
  CLAUDE_CODE_DISABLE_LAUNCHER_SIGN_IN: ["every", HOST],
  CLAUDE_CODE_DISABLE_STARTUP_TOKEN_ASK: ["every", HOST],
  CLAUDE_CODE_EXTRA_BODY: ["every", "fields added to every request the CLI sends with the login; Tomo's sessions send what Tomo sets"],
  CLAUDE_CODE_EXTRA_METADATA: ["every", "fields added to every request the CLI sends with the login; Tomo's sessions send what Tomo sets"],
  CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR: ["every", HOST],
  CLAUDE_CODE_HFI_BEARER_TOKEN: ["every", HOST],
  CLAUDE_CODE_HOST_AUTH_ENV_VAR: ["every", HOST],
  CLAUDE_CODE_HOST_AUTH_ASK_AT_START: ["every", HOST],
  CLAUDE_CODE_HOST_AUTH_REFRESH_TIMEOUT_MS: ["every", HOST],
  CLAUDE_CODE_HOST_AUTH_WAIT: ["every", HOST],
  CLAUDE_CODE_HOST_CREDS_FILE: ["every", HOST],
  CLAUDE_CODE_HOST_GATEWAY_KEY_HELPER: ["every", HOST],
  CLAUDE_CODE_HOST_KEEPS_ROUTE: ["every", HOST],
  CLAUDE_CODE_HOST_ROUTES_TO_PROVIDER: ["every", HOST],
  CLAUDE_CODE_HOST_SESSION_ID: ["every", HOST],
  CLAUDE_CODE_LAUNCHER_RUNS_API_KEY_HELPER: ["every", HOST],
  CLAUDE_CODE_MESSAGING_SOCKET: ["every", HOST],
  CLAUDE_CODE_PROXY_AUTHENTICATE: ["every", "read beside the upstream proxy of a cloud session, with its session tokens; not shown to be the owner's proxy"],
  CLAUDE_CODE_MESSAGING_TOKEN: ["every", HOST],
  CLAUDE_CODE_ORGANIZATION_UUID: ["every", HOST],
  CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: ["every", HOST],
  CLAUDE_CODE_REMOTE_SDK_URL: ["every", HOST],
  CLAUDE_CODE_REMOTE_SESSION_ID: ["every", HOST],
  CLAUDE_CODE_REMOTE_SESSION_UUID: ["every", HOST],
  CLAUDE_CODE_REMOTE_SLACK_THREAD_URL: ["every", HOST],
  CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH: ["every", `${HOST}; the SDK sets it itself for a host that refreshes the login, which Tomo does not`],
  CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH: ["every", `${HOST}; the SDK sets it itself for a host that refreshes the login, which Tomo does not`],
  CLAUDE_CODE_SDK_HAS_QUIET_SESSIONS_ASK: ["every", `${HOST}; the SDK sets it itself when its host answers that ask, which Tomo does not`],
  CLAUDE_CODE_SDK_HAS_SESSIONS_OAUTH_REFRESH: ["every", `${HOST}; the SDK sets it itself for a host that refreshes the login, which Tomo does not`],
  CLAUDE_CODE_SESSION_ACCESS_TOKEN: ["every", HOST],
  CLAUDE_CODE_SESSIONS_OAUTH_TOKEN: ["every", HOST],
  CLAUDE_CODE_SESSION_IDENTITY_TOKEN: ["every", HOST],
  CLAUDE_CODE_USE_CCR_V2: ["every", HOST],
  CLAUDE_CODE_USER_DELEGATED_SESSION_DIRECT_API: ["every", `${HOST}; set to 1 outside one, the CLI exits at start`],
  CLAUDE_CODE_USER_EMAIL: ["every", HOST],
  CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR: ["every", HOST],
  CLAUDE_SESSION_ID: ["every", "the id of the Claude session the daemon was started from; the CLI names its own"],
  CLAUDE_SESSION_IDENTITY_TOKEN_FILE: ["every", HOST],
  CLAUDE_SESSION_INGRESS_TOKEN_FILE: ["every", HOST],
  CLAUDE_TRUSTED_DEVICE_TOKEN: ["every", HOST],

  CCR_AGENT_PROXY_CA_CERT_B64: ["every", RUNNER],
  AGENT_PROXY_AUTH_TOKEN: ["every", RUNNER],
  CCR_AGENT_PROXY_STANDALONE_URL: ["every", RUNNER],
  CCR_AGENT_PROXY_TOKEN_FILE_DESCRIPTOR: ["every", RUNNER],
  CCR_CHECKPOINT_URL: ["every", RUNNER],
  CCR_OAUTH_TOKEN_FILE: ["every", RUNNER],
  CCR_SESSION_ACCOUNT_EMAIL: ["every", RUNNER],
  CCR_SESSION_PROFILE: ["every", RUNNER],
  CLAUDE_CODE_CCR_WORKER_SOCKET: ["every", RUNNER],
  CLAUDE_CODE_RUNNER_MODEL_BETAS: ["every", RUNNER],
  CLAUDE_RUNNER_ACCOUNT_EMAIL: ["every", RUNNER],
  CLAUDE_RUNNER_ACCOUNT_ID: ["every", RUNNER],
  CLAUDE_RUNNER_API_BASE_URL: ["every", RUNNER],
  CLAUDE_RUNNER_GIT_MOUNT_URL: ["every", RUNNER],
  CLAUDE_RUNNER_PRIMARY_REPO_URL: ["every", RUNNER],
  CLAUDE_RUNNER_REPO_URL: ["every", RUNNER],
  CLAUDE_RUNNER_SESSION_ID: ["every", RUNNER],
  CLAUDE_RUNNER_SESSION_UUID: ["every", RUNNER],
  SELF_HOSTED_RUNNER_AGENT_PROXY_URL: ["every", RUNNER],
  SELF_HOSTED_RUNNER_DEBUG_TOKEN_DIR: ["every", RUNNER],
  SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET: ["every", RUNNER],
  SELF_HOSTED_RUNNER_HIDE_TOKEN_FROM_SANDBOX: ["every", RUNNER],
  SELF_HOSTED_RUNNER_LOCK_TO_ACCOUNT: ["every", RUNNER],
  SELF_HOSTED_RUNNER_NO_AGENT_PROXY_SESSION_TOKENS: ["every", RUNNER],
  SELF_HOSTED_RUNNER_POOL_SECRET: ["every", RUNNER],
  SELF_HOSTED_RUNNER_PROXY_AUTHORIZATION_COMMAND: ["every", RUNNER],
  SELF_HOSTED_RUNNER_PROXY_AUTHORIZATION_FILE: ["every", RUNNER],
  SELF_HOSTED_RUNNER_SESSION_IDENTITY_TOKEN: ["every", RUNNER],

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
  CLAUDE_CODE_FEDERATION_CACHE_DIR: ["profile", `${ACCOUNT}: where the OIDC federation token is kept`],
  CLAUDE_CODE_RATE_LIMIT_TIER: ["profile", "the plan of the account the login is for; a profile's is its own"],
  CLAUDE_CODE_SUBSCRIPTION_TYPE: ["profile", "the plan of the account the login is for; a profile's is its own"],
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
  CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH: ["pass", PROVIDER_SCOPED],
  CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH: ["pass", PROVIDER_SCOPED],
  CLAUDE_CODE_SKIP_AWS_CRED_CACHE: ["pass", PROVIDER_SCOPED],
  CLAUDE_CODE_SKIP_BEDROCK_AUTH: ["pass", PROVIDER_SCOPED],
  CLAUDE_CODE_SKIP_FOUNDRY_AUTH: ["pass", PROVIDER_SCOPED],
  CLAUDE_CODE_SKIP_MANTLE_AUTH: ["pass", PROVIDER_SCOPED],
  CLAUDE_CODE_SKIP_VERTEX_AUTH: ["pass", PROVIDER_SCOPED],
  CLAUDE_CODE_SKIP_PROFILE: ["pass", "a startup switch, not a credential"],
  CLAUDE_CODE_STOP_ON_UNUSABLE_PROFILE: ["pass", "a startup switch, not a credential"],
  CLAUDE_CODE_DISABLE_NESTED_SESSION_ID: ["pass", SWITCH],
  CLAUDE_CODE_MCP_APPS_NO_TOOL_ROUTE: ["pass", SWITCH],
  CLAUDE_CODE_USE_COWORK_PLUGINS: ["pass", SWITCH],
  CLAUDE_CODE_USE_NATIVE_FILE_SEARCH: ["pass", SWITCH],
  CLAUDE_CODE_USE_POWERSHELL_TOOL: ["pass", SWITCH],
  CLAUDE_CODE_CERT_STORE: ["pass", TRANSPORT],
  CLAUDE_CODE_CLIENT_CERT: ["pass", TRANSPORT],
  CLAUDE_CODE_CLIENT_KEY: ["pass", TRANSPORT],
  CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: ["pass", TRANSPORT],
  CLAUDE_CODE_ENABLE_PROXY_AUTH_HELPER: ["pass", `${TRANSPORT}; it turns on the proxyAuthHelper of the owner's settings, for the proxy`],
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
