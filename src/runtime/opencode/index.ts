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
  type CreateHostOptions,
  type HostJob,
  type OpencodeHost,
  type PermissionRule,
  type RawEvent,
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
} from "./plugin.js";
export { EventPump, type EventPumpOptions, type PumpItem, type SessionEvents } from "./event-pump.js";
