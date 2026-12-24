import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config, CONFIG_BACKUP_PATH, CONFIG_PATH } from "../config.js";
import { withConfigLockSync } from "../config-file.js";
import { backupFileIfExistsSync, readJsonObjectForRewriteSync, rewriteTargetSync, writeJsonAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";
import { MODEL_ALIASES, canonicalModelId, modelLabel, resolveModelName, sameModel } from "../models.js";
import type { WebModelView } from "../web/protocol.js";
import { isProviderModelId } from "../runtime/model-ref.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import { groupSpending } from "../permissions/group-policy.js";
import { effectiveEffort } from "./effort.js";

/**
 * The one way to switch a session's model, for `/model` and the web UI:
 * resolve, persist `sessionModelOverrides[key]` under the config lock, update
 * memory, close the live session (the SDK id is kept). Nothing changes if any
 * step up to the write refuses or fails.
 */

export type ModelSwitchRefusal =
  /** Not an alias, a known id or a direct model id. */
  | "unknown_model"
  /** `expectedCurrent` was given and the session's model is no longer it. */
  | "model_changed"
  /** `hasTurnInFlight` was given and says a turn is running on the session. */
  | "turn_in_flight"
  /** config.json could not be read or written; the model is unchanged. */
  | "persist_failed"
  /** A `provider/model` id was asked for while a group is summoned into the conversation. */
  | "summon_active";

export type ModelSwitchOutcome =
  | { ok: true; model: string; previous: string; changed: boolean }
  /** `model`: the resolved id, when the name resolved before the refusal. */
  | { ok: false; reason: ModelSwitchRefusal; model?: string };

export interface ModelSwitchDeps {
  /** Shared with the Agent: per-session model overrides read at session create time. */
  modelOverrides: Map<string, string>;
  closeToResume(key: string): void;
  /**
   * When given, a switch is refused (`turn_in_flight`) while this answers
   * true, instead of closing the session under a running turn. The chat
   * command does not pass it.
   */
  hasTurnInFlight?(key: string): boolean;
  /** `provider/model` ids (a model of another runtime). Without these rules provider ids are refused. */
  providerModels?: ProviderModelRules;
}

/** What a model picker asks about `provider/model` ids, per session key. */
export interface ProviderModelRules {
  /** May `key` be put on `model`? The model must be listed and the runtime enabled for this audience. */
  accept(key: string, model: string): boolean;
  /** The ids `key` may be put on: what a picker lists. */
  listed(key: string): readonly string[];
  /** A group is summoned into `key`'s conversation right now. */
  summonActive(key: string): boolean;
  /**
   * A summoned group's turn runs on a session on such a model
   * (`runtimes.opencode.groups`): a summon then refuses nothing. Absent: false.
   */
  servesSummons?(): boolean;
  /** `key`'s conversation is set to run on such a model now. */
  sessionOn(key: string): boolean;
}

export interface ModelSwitchOptions {
  /** The model the caller reviewed; a different current model refuses (`model_changed`). */
  expectedCurrent?: string;
  /** Switching to the model already in use is a no-op (`changed: false`): nothing is written or restarted. */
  unchangedIsNoop?: boolean;
  /**
   * With `unchangedIsNoop`: naming the default model in a session that only
   * follows it is still a choice, and is written (a later default leaves the
   * session where it is). Its live session is not restarted.
   */
  keepsChoice?: boolean;
}

/** The model a session key runs on: its override, else its group policy's `model`, else config.model. */
export function currentSessionModel(overrides: ReadonlyMap<string, string>, key: string): string {
  return overrides.get(key) ?? defaultSessionModel(key);
}

/** What `key` runs on without a choice of its own. */
function defaultSessionModel(key: string): string {
  return policyModel(key) ?? config.model;
}

/** A group's `model` from its policy, read as config holds it now; undefined for any other key or none set. */
export function policyModel(key: string): string | undefined {
  return isGroupSessionKey(key) ? groupSpending(key, config).model : undefined;
}

/** Resolve and validate a model name, without changing anything. `acceptProviderModel`: see resolveModelName. */
export function validateModelChoice(input: string, acceptProviderModel?: (model: string) => boolean): { ok: true; model: string } | { ok: false; reason: "unknown_model"; model?: string } {
  const resolved = resolveModelName(input, acceptProviderModel);
  if (!resolved) return { ok: false, reason: "unknown_model" };
  return { ok: true, model: resolved };
}

/** `input` null: drop the session's own choice, so it follows the default. */
export function switchSessionModel(deps: ModelSwitchDeps, key: string, input: string | null, options: ModelSwitchOptions = {}): ModelSwitchOutcome {
  const rules = deps.providerModels;
  const target = input === null ? { ok: true as const, model: defaultSessionModel(key) }
    : validateModelChoice(input, rules && ((model) => rules.accept(key, model)));
  if (!target.ok) return target;
  const previous = currentSessionModel(deps.modelOverrides, key);
  if (options.expectedCurrent !== undefined && !sameModel(previous, options.expectedCurrent)) {
    return { ok: false, reason: "model_changed", model: target.model };
  }
  const sameRun = options.unchangedIsNoop === true && sameModel(previous, target.model);
  const chosen = deps.modelOverrides.has(key);
  if (sameRun && (input === null ? !chosen : chosen || !options.keepsChoice)) {
    return { ok: true, model: target.model, previous, changed: false };
  }
  // Without `runtimes.opencode.groups`, a session on a `provider/model` id
  // serves the owner's own turns only, and a summoned group's turn may not
  // run on it (see `/summon`, refused the other way round). Only reachable
  // with `rules`: no such id validates without them.
  if (rules && isProviderModelId(target.model) && rules.summonActive(key) && rules.servesSummons?.() !== true) return { ok: false, reason: "summon_active", model: target.model };
  // Checked last, right before the synchronous write and close: no turn can
  // start in between on this (single) event loop.
  if (deps.hasTurnInFlight?.(key)) return { ok: false, reason: "turn_in_flight", model: target.model };
  if (!persistModelOverride(key, input === null ? undefined : target.model)) return { ok: false, reason: "persist_failed", model: target.model };
  if (input === null) deps.modelOverrides.delete(key);
  else deps.modelOverrides.set(key, target.model);
  // Model changes require a fresh SDK child process, but keep the SDK
  // session ID so continuity survives the switch.
  if (!sameRun) deps.closeToResume(key);
  return { ok: true, model: target.model, previous, changed: true };
}

/** The models a picker offers: each alias target once, in MODEL_ALIASES order, with every alias naming it. */
export function modelChoices(): Array<{ id: string; label: string; aliases: string[] }> {
  const choices = new Map<string, { id: string; label: string; aliases: string[] }>();
  for (const [alias, id] of Object.entries(MODEL_ALIASES)) {
    const choice = choices.get(id) ?? { id, label: modelLabel(id), aliases: [] };
    choice.aliases.push(alias);
    choices.set(id, choice);
  }
  return [...choices.values()];
}

/** What the web Study's Model page shows for a session key (no browser session id or write access: the caller adds those). */
export function describeSessionModel(overrides: ReadonlyMap<string, string>, key: string, busy: boolean, providerModels: readonly string[] = []): Omit<WebModelView, "sessionId" | "writable"> {
  // A stored alias or an older config's `claude-opus-5-5[1m]` is shown as the
  // full id the options use, so the picker marks it current.
  const current = canonicalModelId(currentSessionModel(overrides, key));
  // What the conversation falls back to without its own choice: a group's policy model, else the default.
  const defaultModel = canonicalModelId(defaultSessionModel(key));
  return {
    model: { id: current, label: modelLabel(current) },
    defaultModel: { id: defaultModel, label: modelLabel(defaultModel) },
    overridden: overrides.has(key),
    effort: effectiveEffort(config, key),
    busy,
    // After the Claude models: the `provider/model` ids this conversation may be put on (none unless the caller lists them).
    options: [...modelChoices(), ...providerModels.map((id) => ({ id, label: modelLabel(id), aliases: [] }))],
  };
}

/** Persist a model override into config.json; undefined removes it. Returns
 *  false (after logging, leaving in-memory state untouched) if the file can't
 *  be read or written. */
function persistModelOverride(key: string, model: string | undefined): boolean {
  try {
    if (model === undefined) {
      removeFromConfigFile(key, ["sessionModelOverrides"]);
      delete config.sessionModelOverrides[key];
      return true;
    }
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
    // Shared config lock, re-read inside it (see saveConfig).
    withConfigLockSync(CONFIG_PATH, () => {
      const cfg = readJsonObjectForRewriteSync(CONFIG_PATH);
      const overrides = (cfg.sessionModelOverrides ?? {}) as Record<string, string>;
      overrides[key] = model;
      cfg.sessionModelOverrides = overrides;
      backupConfigFile();
      writeJsonAtomicSync(rewriteTargetSync(CONFIG_PATH), cfg, { mode: 0o600 });
    });
    config.sessionModelOverrides[key] = model;
    return true;
  } catch (err) {
    log.error({ err, key }, "Failed to persist model override");
    return false;
  }
}

type PerSessionField = "sessionModelOverrides" | "sessionEffortOverrides";

/**
 * Take `key` out of the per-session maps of config.json; without an entry
 * there, nothing is written. An emptied map stays as `{}`: with the field gone,
 * a `tomo config` menu open meanwhile would write its old copy back whole
 * (`threeWayMerge` merges two objects entry by entry, not one and an absence).
 */
function removeFromConfigFile(key: string, fields: readonly PerSessionField[]): void {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  withConfigLockSync(CONFIG_PATH, () => {
    const cfg = readJsonObjectForRewriteSync(CONFIG_PATH);
    let changed = false;
    for (const field of fields) {
      const entries = cfg[field] as Record<string, unknown> | undefined;
      if (!entries || !Object.hasOwn(entries, key)) continue;
      delete entries[key];
      changed = true;
    }
    if (!changed) return;
    backupConfigFile();
    writeJsonAtomicSync(rewriteTargetSync(CONFIG_PATH), cfg, { mode: 0o600 });
  });
}

/**
 * The session is gone for good (a deleted space): its model and effort
 * entries go with it. A config.json that cannot be written is logged and keeps
 * them, harmless: the key is never used again.
 */
export function forgetSessionSettings(modelOverrides: Map<string, string>, key: string): void {
  try {
    removeFromConfigFile(key, ["sessionModelOverrides", "sessionEffortOverrides"]);
  } catch (err) {
    log.warn({ err, key }, "A deleted session's settings could not be removed from config.json");
  }
  modelOverrides.delete(key);
  delete config.sessionModelOverrides[key];
  delete config.sessionEffortOverrides?.[key];
}

/** Back up ~/.tomo/config.json before a programmatic rewrite. */
export function backupConfigFile(): void {
  mkdirSync(dirname(CONFIG_BACKUP_PATH), { recursive: true });
  backupFileIfExistsSync(CONFIG_PATH, CONFIG_BACKUP_PATH, { mode: 0o600 });
}
