// A model named as `provider/model[#variant]`: how a runtime other than Claude
// is asked for one. Neutral ground (no SDK import, no config import): config
// parsing, the model pickers and the runtime selector all judge such an id
// through this file, so they cannot disagree about what one is or about when
// it is accepted.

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
  /**
   * Group sessions, and a group's summoned turns on the owner's conversation,
   * may run on OpenCode too. Off (or absent): the owner's conversation and
   * its tasks only.
   */
  groups?: boolean;
}

/** What a build with no `runtimes` block runs with: the runtime is off. */
export const OPENCODE_RUNTIME_OFF: OpencodeRuntimeConfig = { enabled: false, models: [], groups: false };

// The provider is one lower-case word. The model may itself hold slashes
// (`openrouter/openai/gpt-4o-mini`). No whitespace anywhere, and the value is
// not trimmed: an id with a space around it is not the id that is listed.
const MODEL_REF_RE = /^([a-z][a-z0-9_-]*)\/([A-Za-z0-9][A-Za-z0-9._:/-]*?)(?:#([A-Za-z0-9][A-Za-z0-9._-]*))?$/;

/** `raw` as a `provider/model[#variant]` id, or undefined when it is not one. */
export function parseModelRef(raw: string): ModelRef | undefined {
  const match = MODEL_REF_RE.exec(raw);
  if (!match) return undefined;
  const [, providerID, modelID, variant] = match;
  if (modelID.endsWith("/")) return undefined;
  return { providerID, modelID, ...(variant !== undefined ? { variant } : {}) };
}

export function isProviderModelId(raw: string): boolean {
  return parseModelRef(raw) !== undefined;
}

/**
 * Whether `model` may be used as a `provider/model` id: the runtime is
 * switched on, the id parses, and it is one the config lists (compared as
 * written). With the switch off this is false for every input, so every
 * caller answers as it did before the runtime existed.
 */
export function isListedProviderModel(model: string, opencode: OpencodeRuntimeConfig): boolean {
  return opencode.enabled && isProviderModelId(model) && opencode.models.includes(model);
}
