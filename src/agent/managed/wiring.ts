/**
 * How the daemon wires cloud-hosted tasks (Claude Managed Agents): the
 * backend built over the task table and the keychain, and the two checks
 * task_spawn makes before it starts one.
 */
import { join } from "node:path";
import { config } from "../../config.js";
import { KeychainBackend } from "../../credentials/store.js";
import { taskIdFromSessionKey } from "../../sessions/keys.js";
import { buildTaskSelfTools } from "../../mcp/subsession-tools.js";
import { buildManagedSubsessionPrompt } from "../subsessions/prompt.js";
import type { SubsessionService } from "../subsessions/service.js";
import type { SubsessionStore } from "../subsessions/store.js";
import { ManagedBackend, type ManagedBackendDeps } from "./backend.js";
import { ManagedProvisioner } from "./provision.js";
import { checkRepo, mountToken, withRepoTools, type RepoSpawn, type TaskRepoDeps } from "./repos.js";
import { cloudSpendRecorder } from "./spend.js";
import type { UsageLedger } from "../../usage/ledger.js";
import { customToolsFrom, type TaskToolDefinition } from "./tools.js";

/**
 * The backend for cloud-hosted tasks (Claude Managed Agents). The API key
 * is read from the keychain when a client is made and handed to that
 * client alone: it never goes into process.env, where auth.ts would take
 * it over every local session (API billing for everything).
 */
export function createManagedBackend(store: SubsessionStore, subsessions: () => SubsessionService | undefined, ledger: Pick<UsageLedger, "appendFor" | "lastCloudCents">): ManagedBackend {
  const keychain = new KeychainBackend();
  const m = () => config.managedAgents;
  const record = (key: string) => {
    const id = taskIdFromSessionKey(key);
    try { return id ? store.get(id) : undefined; } catch { return undefined; }
  };
  const taskRepos: TaskRepoDeps = {
    repos: () => m().repos,
    readToken: (name) => keychain.get(name),
    repoOf: (key) => record(key)?.remote?.repo,
    updateRepo: (key, patch) => {
      const id = taskIdFromSessionKey(key);
      if (!id) return;
      store.update(id, (r) => { if (r.remote?.repo) patch(r.remote.repo); });
    },
  };
  // The task_* tools, task_finish adding what the repository holds to the
  // report, and open_pr (refused unless the task may push).
  const tools = (key: string) => withRepoTools(buildTaskSelfTools({
    service: subsessions, key, ownerMessages: config.subsessions.ownerMessages, managed: true,
  }) as unknown as TaskToolDefinition[], key, taskRepos);
  const getRecord = (id: string) => { try { return store.get(id); } catch { return undefined; } };
  const updateRemote: ManagedBackendDeps["updateRemote"] = (id, patch) => store.update(id, (r) => {
    r.remote ??= { budgetCents: 0 };
    patch(r.remote);
  })?.remote;
  return new ManagedBackend({
    config: () => ({
      credentialName: m().credentialName,
      defaultModel: m().defaultModel,
      budgetStepCents: Math.round(m().perTaskBudgetUsd * 100),
      baseURL: m().baseUrl,
    }),
    readApiKey: (name) => keychain.get(name),
    repoToken: (repo) => mountToken(taskRepos, repo),
    provisioner: new ManagedProvisioner(join(config.tomoHome, "data", "managed-agents.json")),
    agentSpec: () => ({
      system: buildManagedSubsessionPrompt({
        agentName: config.agentName ?? "Tomo",
        ownerName: config.owner?.displayName ?? config.owner?.name ?? "the owner",
        ownerMessages: config.subsessions.ownerMessages,
      }),
      // The descriptions do not depend on the key; one set for the agent object.
      customTools: customToolsFrom(tools("task:s0")),
      model: m().defaultModel,
    }),
    tools,
    getRecord,
    updateRemote,
    onUsage: cloudSpendRecorder(ledger, { getRecord, updateRemote }),
    noteToolUse: (key) => subsessions()?.noteToolUse(key),
  });
}

/** Why a cloud task can't be spawned right now, or undefined when it can (task_spawn backend "managed"). */
export async function managedReady(): Promise<string | undefined> {
  const m = config.managedAgents;
  if (!m.enabled) return "cloud tasks are off (managedAgents.enabled is false in the config)";
  try {
    const key = await new KeychainBackend().get(m.credentialName);
    return key ? undefined : `there is no Anthropic API key in the keychain under "${m.credentialName}"`;
  } catch {
    return "the keychain could not be read";
  }
}

/** Whether a cloud task may work on this repository, and what its record keeps of it (task_spawn `repo`). */
export function managedRepo(repo: string, branch?: string): Promise<{ ok: true; repo: RepoSpawn } | { ok: false; error: string }> {
  const keychain = new KeychainBackend();
  return checkRepo({ repos: () => config.managedAgents.repos, readToken: (name) => keychain.get(name) }, repo, branch);
}
