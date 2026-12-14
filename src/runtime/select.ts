// Which runtime a session is built on. One function, no SDK import, and it
// fails closed: anything it is not sure about runs on Claude.

import { isTaskSessionKey } from "../sessions/keys.js";
import type { RuntimeId } from "./ids.js";
import { isListedProviderModel, isProviderModelId, parseModelRef, type ModelRef, type OpencodeRuntimeConfig } from "./model-ref.js";

export interface RuntimeChoiceInput {
  key: string;
  /** The model chosen for the key (its override, or a task's model); undefined: the default model. */
  model: string | undefined;
  opencode: OpencodeRuntimeConfig;
  /** The owner's `dm:` key; undefined when no owner is configured. */
  ownerKey: string | undefined;
  /** For a `task:` key: the session that started it, and whether its work is scoped to a group.
   *  Without it a task key is not the owner's key, so it runs on Claude. */
  task?: { parentKey: string; groupScope: boolean };
}

export type RuntimeChoice =
  /** `refused`: why a `provider/model` id was not honoured. `model` is then undefined (the default model). */
  | { runtime: Extract<RuntimeId, "claude">; model: string | undefined; refused?: string }
  | { runtime: Extract<RuntimeId, "opencode">; model: ModelRef };

/**
 * OpenCode only when all of these hold: the switch is on; `model` is a
 * `provider/model` id the config lists; and the key is the owner's `dm:` key,
 * or a task whose parent is that key and whose scope is not a group. Anything
 * else is Claude. A `provider/model` id that is turned down is not handed to
 * Claude either (it could only fail there): the session runs on the default
 * model and `refused` says why.
 *
 * With the switch off the answer is `{ runtime: "claude", model }` for every
 * input, the model untouched.
 */
export function chooseRuntime(input: RuntimeChoiceInput): RuntimeChoice {
  const { key, model, opencode, ownerKey, task } = input;
  if (!opencode.enabled) return { runtime: "claude", model };
  if (model === undefined || !isProviderModelId(model)) return { runtime: "claude", model };
  const refuse = (refused: string): RuntimeChoice => ({ runtime: "claude", model: undefined, refused });
  if (!isListedProviderModel(model, opencode)) return refuse(`"${model}" is not listed in runtimes.opencode.models`);
  if (ownerKey === undefined) return refuse("no owner is configured");
  if (task && isTaskSessionKey(key)) {
    if (task.parentKey !== ownerKey) return refuse("the task was not started from the owner's conversation");
    if (task.groupScope) return refuse("the task works for a group");
  } else if (key !== ownerKey) {
    return refuse("only the owner's conversation can run on this model");
  }
  const ref = parseModelRef(model);
  // Unreachable while isListedProviderModel parses the same way; kept so a
  // change there cannot hand an unparsed id to a runtime.
  if (!ref) return refuse(`"${model}" is not a provider/model id`);
  return { runtime: "opencode", model: ref };
}

/**
 * The model a session that can only run on Claude is opened with: `model`,
 * unless it is a `provider/model` id, which Claude could only refuse on every
 * turn. Then the default model (undefined), and `setAside` says why the id is
 * not in use. With the switch off `model` comes back untouched, whatever it is.
 */
export function claudeOnlyModel(input: RuntimeChoiceInput): { model: string | undefined; setAside?: string } {
  const choice = chooseRuntime(input);
  if (choice.runtime !== "claude") return { model: undefined, setAside: "no OpenCode runtime is running in this build" };
  return { model: choice.model, ...(choice.refused !== undefined ? { setAside: choice.refused } : {}) };
}
