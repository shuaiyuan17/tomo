// Which runtime a session is built on. One function, no SDK import, and it
// fails closed: anything it is not sure about runs on Claude.

import { isGroupSessionKey, isSpaceSessionKey, isTaskSessionKey } from "../sessions/keys.js";
import type { RuntimeId } from "./ids.js";
import { isListedProviderModel, isProviderModelId, parseModelRef, type ModelRef, type OpencodeRuntimeConfig } from "./model-ref.js";

export interface RuntimeChoiceInput {
  key: string;
  /** The model chosen for the key (its override, or a task's model); undefined: the default model. */
  model: string | undefined;
  opencode: OpencodeRuntimeConfig;
  /** The owner's `dm:` key; undefined when no owner is configured. */
  ownerKey: string | undefined;
  /** The key is a project's (`isProjectSessionKey`): its coordinator runs on Claude only. */
  project?: boolean;
  /** For a `task:` key; without it a task key runs on Claude. `ownerEquivalent`: the parent is a `groupFullAccess` group. */
  task?: { parentKey: string; groupScope: boolean; ownerEquivalent?: boolean };
}

export type RuntimeChoice =
  /** `refused`: why a `provider/model` id was not honoured. `model` is then undefined (the default model). */
  | { runtime: Extract<RuntimeId, "claude">; model: string | undefined; refused?: string }
  | { runtime: Extract<RuntimeId, "opencode">; model: ModelRef };

/**
 * OpenCode only when the switch is on, `model` is a listed `provider/model`
 * id, an owner is configured, and the key is the owner's `dm:` key, a
 * non-group-scoped task of it or of a `groupFullAccess` group, a space that
 * is no project (the owner's alone, with no tools), or (with
 * `runtimes.opencode.groups`) a group's key. Anything else is Claude; a
 * turned-down `provider/model` id runs on the default model with `refused`
 * saying why, since Claude could only fail on it.
 */
export function chooseRuntime(input: RuntimeChoiceInput): RuntimeChoice {
  const { key, model, opencode, ownerKey, task, project } = input;
  if (!opencode.enabled) return { runtime: "claude", model };
  if (model === undefined || !isProviderModelId(model)) return { runtime: "claude", model };
  const refuse = (refused: string): RuntimeChoice => ({ runtime: "claude", model: undefined, refused });
  if (!isListedProviderModel(model, opencode)) return refuse(`"${model}" is not listed in runtimes.opencode.models`);
  if (ownerKey === undefined) return refuse("no owner is configured");
  if (project) return refuse("a project's coordinator runs on Claude models only");
  if (task && isTaskSessionKey(key)) {
    if (task.parentKey !== ownerKey && task.ownerEquivalent !== true) return refuse("the task was not started from the owner's conversation");
    if (task.groupScope) return refuse("the task works for a group");
  } else if (key !== ownerKey && !isSpaceSessionKey(key) && !(opencode.groups === true && isGroupSessionKey(key))) {
    return refuse("only the owner's conversation can run on this model");
  }
  const ref = parseModelRef(model);
  // Unreachable while isListedProviderModel parses the same way; kept so a
  // change there cannot hand an unparsed id to a runtime.
  if (!ref) return refuse(`"${model}" is not a provider/model id`);
  return { runtime: "opencode", model: ref };
}
