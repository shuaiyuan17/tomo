// `provider/model[#variant]`, how a runtime other than Claude is asked for a
// model. No SDK or config import: every judge of such an id uses this file.

export interface ModelRef {
  providerID: string;
  modelID: string;
  /** The part after `#` (a reasoning level, say), when one is given. */
  variant?: string;
}

/** The `runtimes.opencode` config block. */
export interface OpencodeRuntimeConfig {
  enabled: boolean;
  /** The `provider/model` ids a session may be put on, as written. */
  models: readonly string[];
  /** Group sessions (and a group's summoned turns) may run on OpenCode too. Off: the owner's conversation and its tasks only. */
  groups?: boolean;
}

/** What a build with no `runtimes` block runs with: the runtime is off. */
export const OPENCODE_RUNTIME_OFF: OpencodeRuntimeConfig = { enabled: false, models: [], groups: false };

// The model may hold slashes (`openrouter/openai/gpt-4o-mini`). Not trimmed:
// an id with a space around it is not the listed id.
const MODEL_REF_RE = /^([a-z][a-z0-9_-]*)\/([A-Za-z0-9][A-Za-z0-9._:/-]*?)(?:#([A-Za-z0-9][A-Za-z0-9._-]*))?$/;

/** `raw` as a `provider/model[#variant]` id, or undefined when it is not one. */
export function parseModelRef(raw: string): ModelRef | undefined {
  const [, providerID, modelID, variant] = MODEL_REF_RE.exec(raw) ?? [];
  if (providerID === undefined || modelID === undefined || modelID.endsWith("/")) return undefined;
  return { providerID, modelID, ...(variant !== undefined ? { variant } : {}) };
}

export function isProviderModelId(raw: string): boolean {
  return parseModelRef(raw) !== undefined;
}

/** The runtime is on, the id parses and the config lists it as written. */
export function isListedProviderModel(model: string, opencode: OpencodeRuntimeConfig): boolean {
  return opencode.enabled && isProviderModelId(model) && opencode.models.includes(model);
}
