/**
 * The OpenCode runtime's door: code outside this folder imports from here
 * (and from install.ts, which only puts the runtime on disk and loads
 * nothing). eslint.config.js holds that.
 *
 * Importing this file does not load OpenCode: that happens in `loadOpencode`,
 * which whoever turns the runtime on calls once, at daemon start.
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
  openLoginHost,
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
export { OpencodeContextStore, readOpencodeSummaryBlocks, coveredThrough, type ContextBlock, type ContextState } from "./context-store.js";
