/**
 * The OpenCode runtime's door for code outside this folder (with install.ts;
 * eslint.config.js holds it). Importing it does not load OpenCode:
 * `loadOpencode` does, once, at daemon start.
 */
export { loadOpencode, opencodeGlobalDirs, type LoadOpencodeOptions, type OpencodeModule } from "./load.js";
export {
  createHost,
  sessionPermissions,
  OPENCODE_AGENT,
  OPENCODE_HOST_CALLS,
  SESSION_NOT_FOUND,
  type CreateHostOptions,
  type HostJob,
  type OpencodeHost,
  type PermissionRule,
  type PromptFile,
  type RawEvent,
  type SessionInfo,
} from "./host.js";
export {
  BindingRegistry,
  bindingPermissions,
  sessionShellVariables,
  tomoPlugin,
  HOST_NAMESPACE,
  OPENCODE_PLUGIN_ID,
  type SessionBinding,
  type SessionBindings,
  type TomoPlugin,
  type TomoPluginOptions,
} from "./plugin.js";
export { OUTPUT_WITHHELD, type OutputRedactor } from "./redact.js";
export { OpencodeSession, type OpencodeSessionDeps, type PrepareBlock } from "./session.js";
export {
  OpencodeRuntime,
  opencodeHostStarter,
  type OpencodeModel,
  type OpencodeOpenRequest,
  type OpencodePrepareRequest,
  type OpencodeRuntimeOptions,
  type OpencodeSessionRuntime,
  type PreparedOpencodeSession,
} from "./runtime.js";
export { EventPump, type EventPumpOptions, type PumpItem, type SessionEvents } from "./event-pump.js";
export {
  openaiLogout,
  openaiSignIns,
  openLoginHost, hasGoogleKey,
  readStoredOpenaiSignIns,
  runOpenaiLogin, signInLink,
  SignInStoreError,
  withoutSecrets,
  LOGIN_HOST_CALLS,
  type LoginHost,
  type LoginIo,
  type OpenaiLoginResult,
  type OpenaiSignIn,
  type StoredOpenaiSignIn,
} from "./login.js";
export { OpencodeContexts, ContextUnavailableError, type OpencodeContext, type ForceCompactOutcome, type BrokenRecord } from "./context.js";
export { OpencodeContextStore, type ContextBlock, type ContextState } from "./context-store.js";
