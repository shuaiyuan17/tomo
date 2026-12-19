/**
 * Every check a new task passes before it is created: its model, what its
 * backend needs and who may start one (a cloud or agent CLI task from the
 * owner's own conversation only), secrets in a brief that leaves this
 * machine, the open-task limits (a group's own, and the slot kept for the
 * owner), and an id no registry session still holds. Nothing is kept here.
 */
import { log } from "../../logger.js";
import { isDmSessionKey, isGroupSessionKey } from "../../sessions/keys.js";
import { isProviderModelId } from "../../runtime/model-ref.js";
import { MODEL_ALIASES } from "../../models.js";
import { type CreateTaskInput, type SubsessionStore } from "./store.js";
import { findSecret } from "../managed/secrets.js";
import { pushBranchFor, type RepoSpawn } from "../managed/repos.js";
import { OPEN_STATUSES } from "./types.js";
import { taskNumber } from "./record-helpers.js";
import type { ServiceHost } from "./service-host.js";

export const SECRETS_UNKNOWN = "Tomo can't check the text against the credentials it holds: the credential broker is off (credentialBroker.enabled) or hasn't loaded them yet";
/** Open tasks one group may hold when it is not the owner's equal (`groupPolicies` `subsessions`); it never takes the last of `maxOpen` either. */
export const GROUP_MAX_OPEN = 2;

/**
 * Models a task may use: aliases opus / sonnet / fable, or any full id that is not a Haiku model.
 * `acceptProviderModel` is asked about any other name and says whether it is a
 * `provider/model` id this task may run on; without it none is.
 */
export function validateTaskModel(model: string, acceptProviderModel?: (model: string) => boolean): string | null {
  const name = model.trim();
  if (!name) return "model is empty";
  if (/haiku/i.test(name)) return "Haiku is not offered for sub-sessions: a sub-session means a long task, and the savings don't cover the rework. Use sonnet for routine work.";
  if (name in MODEL_ALIASES || /^claude-/.test(name)) return null;
  if (acceptProviderModel?.(name)) return null;
  return `unknown model "${name}"; use opus, sonnet or fable`;
}

/** A model for an agent CLI task (backend acp): the agent's own id, passed to it as is (it says whether it takes it). */
export function validateAgentModel(model: string): string | null {
  const name = model.trim();
  if (!name) return "model is empty";
  return /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/.test(name) ? null : `"${name}" does not look like a model id`;
}

/** What task_spawn gives. */
export interface SpawnInput { title: string; brief: string; quote?: string[]; model?: string; effort?: string; backend?: "local" | "managed" | "acp"; budgetCents?: number; repo?: RepoSpawn; agent?: string; cwd?: string; readOnly?: boolean }

export class SpawnAdmission {
  constructor(private readonly host: ServiceHost) {}

  // The service's members under the names the methods below were written with.
  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /**
   * May `parentKey` start this task now? The refusal as the caller is told
   * it, or what to create. The id reservation is the last check, so the
   * caller creates the task at once.
   */
  admit(parentKey: string, input: SpawnInput): { ok: false; error: string } | { ok: true; create: CreateTaskInput } {
    const cfg = this.deps.config();
    if (input.model !== undefined) {
      // An agent CLI names its own vendor's models.
      const problem = input.backend === "acp"
        ? validateAgentModel(input.model)
        : input.backend === undefined || input.backend === "local" ? this.localModelProblem(parentKey, input.model) : validateTaskModel(input.model);
      if (problem) return { ok: false, error: problem };
    } else if (input.backend === undefined || input.backend === "local") {
      const problem = this.defaultModelProblem(parentKey);
      if (problem) return { ok: false, error: problem };
    }
    let managed: CreateTaskInput["managed"];
    let acp: CreateTaskInput["acp"];
    if (input.repo && input.backend !== "managed") return { ok: false, error: "A repository is only for a cloud task (backend \"managed\")." };
    // No message of a group that is not the owner's equal is the owner's own words (task_spawn refuses it there too).
    if (input.quote?.length && isGroupSessionKey(parentKey) && !this.deps.ownerEquivalentScope?.(parentKey)) {
      return { ok: false, error: "A quote is the owner's own words, and no message of this group counts as that. Put what was asked into the brief instead." };
    }
    if ((input.agent !== undefined || input.cwd !== undefined || input.readOnly !== undefined) && input.backend !== "acp") return { ok: false, error: "agent, cwd and read_only are only for an agent CLI task (backend \"acp\")." };
    if (input.backend === "acp") {
      if (!this.deps.acpBackend?.() || !this.deps.acpPlace) return { ok: false, error: "Agent CLI tasks are off: they need acp.enabled in the config." };
      // Outside every hook Tomo has on a Claude session (memory guard, group privacy): the owner's own tasks only.
      // A `groupFullAccess` group has the owner's reach (permissions/group-policy.ts).
      if (!isDmSessionKey(parentKey) && !this.deps.ownerEquivalentScope?.(parentKey)) return { ok: false, error: "An agent CLI task can only be started from the owner's own conversation." };
      if (!input.agent) return { ok: false, error: "An agent CLI task needs `agent` (one of acp.agents)." };
      // The brief goes to the agent's vendor, and stays in its history.
      const problem = this.cloudTextProblem([input.title, input.brief, ...(input.quote ?? [])]);
      if (problem?.reason === "unchecked") return { ok: false, error: `${SECRETS_UNKNOWN}. Turn it on, or try again in a minute.` };
      if (problem) return { ok: false, error: `The brief holds ${problem.what}. An agent CLI task's brief goes to the agent's vendor: take it out and spawn again.` };
      const place = this.deps.acpPlace(input.agent, input.cwd, input.readOnly);
      if (!place.ok) return { ok: false, error: place.error };
      acp = { agent: place.agent, cwd: place.cwd, ...(place.scratch ? { scratch: true } : {}), ...(place.readOnly ? { readOnly: true } : {}) };
    }
    if (input.backend === "managed") {
      // Billed to the API key, and its repository work uses the owner's token: the owner's tasks (and an owner's equal's) only.
      if (!isDmSessionKey(parentKey) && !this.deps.ownerEquivalentScope?.(parentKey)) return { ok: false, error: "A cloud task can only be started from the owner's own conversation." };
      const limits = this.deps.managedLimits?.();
      if (!limits || !this.deps.managedBackend?.()) {
        return { ok: false, error: "Cloud tasks are off: they need managedAgents.enabled in the config and an Anthropic API key in the keychain." };
      }
      // The brief leaves this machine and stays on Anthropic's servers until the task ends.
      const problem = this.cloudTextProblem([input.title, input.brief, ...(input.quote ?? [])]);
      if (problem?.reason === "unchecked") return { ok: false, error: `${SECRETS_UNKNOWN}. Turn it on, or try again in a minute.` };
      if (problem) {
        return { ok: false, error: `The brief holds ${problem.what}. A cloud task's brief leaves this machine and is kept on Anthropic's servers, and the task can't use your credentials anyway: take it out and spawn again.` };
      }
      const cap = input.budgetCents ?? limits.budgetCents;
      if (!Number.isFinite(cap) || cap < 1 || cap > limits.budgetCents) {
        return { ok: false, error: `A cloud task's budget is more than $0 and at most $${(limits.budgetCents / 100).toFixed(2)} (managedAgents.perTaskBudgetUsd).` };
      }
      managed = {
        budgetCents: Math.floor(cap),
        // A write task's one branch, named from its id and title.
        ...(input.repo ? { repo: { ...input.repo, ...(input.repo.access === "write" ? { pushBranch: (id: string) => pushBranchFor(id, input.title) } : {}) } } : {}),
      };
    }
    const openTasks = this.store.list().filter((t) => OPEN_STATUSES.has(t.status));
    const open = openTasks.length;
    if (open >= cfg.maxOpen) {
      return { ok: false, error: `${open} sub-sessions are already open (limit ${cfg.maxOpen}). Finish or cancel one first.` };
    }
    // A group that is not the owner's equal (`subsessions`) must not fill the slots the owner's own work needs.
    if (isGroupSessionKey(parentKey) && !this.deps.ownerEquivalentScope?.(parentKey)) {
      const own = openTasks.filter((t) => t.parentKey === parentKey).length;
      if (own >= GROUP_MAX_OPEN) return { ok: false, error: `This group already has ${own} open sub-sessions (at most ${GROUP_MAX_OPEN} for a group). Finish or cancel one first.` };
      if (open >= cfg.maxOpen - 1) return { ok: false, error: `${open} sub-sessions are already open, and the last slot (limit ${cfg.maxOpen}) is kept for the owner. Finish or cancel one first.` };
    }
    // A new id must not land on a task session the registry still links
    // (a lost table, say): the new task would resume that conversation's
    // history. From an unreadable registry nothing is known about those, so
    // no new id is given out at all, and the caller is told so.
    if (!this.reserveRegistryIds()) {
      return { ok: false, error: "The session registry can't be read right now, so no new sub-session can be started safely. Try again later." };
    }
    return {
      ok: true,
      create: {
        parentKey, title: input.title, brief: input.brief,
        ...(input.quote ? { quote: input.quote } : {}),
        ...(input.model ? { model: input.model.trim() } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(managed ? { managed } : {}),
        ...(acp ? { acp } : {}),
      },
    };
  }

  /**
   * A local task's model, checked for spawn: a `provider/model` id is
   * accepted only when the OpenCode runtime may run a task of `parentKey` on
   * it. With the switch off the answer is validateTaskModel's alone, so such
   * an id is an unknown model, as before there was a second runtime.
   */
  private localModelProblem(parentKey: string, model: string): string | null {
    const opencode = this.deps.opencode?.enabled() ? this.deps.opencode : undefined;
    if (!opencode) return validateTaskModel(model);
    const name = model.trim();
    if (!isProviderModelId(name)) return validateTaskModel(model);
    const refusal = opencode.spawnRefusal(parentKey, name);
    return refusal === null ? null : `${name} can't run this task: ${refusal.reason}. Use opus, sonnet or fable.`;
  }

  /**
   * A local task spawned with no model runs on `subsessions.defaultModel`.
   * When that is a `provider/model` id the selector would put on OpenCode but
   * that cannot run there, the task is refused as one naming it would be. An
   * id the selector turns down (a group's task) is not: such a session runs
   * on Claude's default model, with one log line. Nothing is asked while the
   * switch is off, or for a default that is not such an id.
   */
  private defaultModelProblem(parentKey: string): string | null {
    const opencode = this.deps.opencode?.enabled() ? this.deps.opencode : undefined;
    const name = this.deps.config().defaultModel?.trim();
    if (!opencode || !name || !isProviderModelId(name)) return null;
    const refusal = opencode.spawnRefusal(parentKey, name);
    return refusal === null || refusal.claude ? null : `${name} (subsessions.defaultModel) can't run this task: ${refusal.reason}. Give it model opus, sonnet or fable.`;
  }

  /**
   * Moves the next id past every task session the registry links. False when
   * the registry can't be read (or the reservation can't be written): no new
   * id may be given out then.
   */
  private reserveRegistryIds(): boolean {
    try {
      if (!this.deps.registryReadable()) return false;
      const highest = Math.max(0, ...this.deps.registryTaskKeys().map(taskNumber));
      if (highest >= this.store.read().nextId) this.store.reserveIdsThrough(highest);
      return true;
    } catch (err) {
      log.error({ err }, "Could not reserve sub-session ids past the registry's task sessions");
      return false;
    }
  }

  /** Why these words may not go to a cloud task: they hold a secret (`what`), or the stored credentials to check them for are not known. */
  cloudTextProblem(texts: readonly string[]): { reason: "secret"; what: string } | { reason: "unchecked" } | undefined {
    if (this.deps.managedSecretsKnown?.() === false) return { reason: "unchecked" };
    const what = findSecret(texts);
    return what ? { reason: "secret", what } : undefined;
  }
}
