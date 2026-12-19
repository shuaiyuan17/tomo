/**
 * Which backend a task's turns run on. Its own state is the backends
 * themselves: one per kind a record can name, built once.
 */
import { ACP_TRAITS, LocalBackend, OPENCODE_TRAITS, UnavailableBackend, type TaskBackend, type TaskBackendKind } from "./backend.js";
import type { TaskRef } from "./service-host.js";
import type { SubsessionServiceDeps } from "./service-types.js";
import type { SubsessionRecord } from "./types.js";

/** A cloud-hosted task's backend while none is set up. */
const MANAGED_OFF = new UnavailableBackend("cloud tasks (managedAgents) are turned off or have no API key");
const ACP_OFF = new UnavailableBackend("agent CLI tasks (acp) are turned off (acp.enabled)", "acp", ACP_TRAITS);

/** What picking a backend needs from the service. All read at call time. */
export interface TaskBackendsHost {
  /** A task's record, undefined when it has none or the table cannot be read. */
  safeGet(id: string): SubsessionRecord | undefined;
  /** The model a record's turns resolve to (SubsessionService.modelOf). */
  modelOf(record: Pick<SubsessionRecord, "model"> | undefined): string | undefined;
}

export class TaskBackends {
  /**
   * Every backend a record can name, by `SubsessionRecord.backend` (unset:
   * local). A new kind is one more entry here; what the service needs to
   * know about it beyond the TaskBackend calls is its `traits`.
   */
  private readonly backends: Record<TaskBackendKind, () => TaskBackend>;
  /** The local backend for a task whose session runs on OpenCode: the same session plumbing, other traits. */
  private readonly opencodeLocal: TaskBackend;

  constructor(private readonly deps: SubsessionServiceDeps, private readonly host: TaskBackendsHost) {
    const local = new LocalBackend(deps);
    // Its conversation is an OpenCode one: the registry's Claude-only answer would call it gone.
    this.opencodeLocal = new LocalBackend({ ...deps, hasSdkSession: (key) => deps.opencode?.hasSession(key) === true }, OPENCODE_TRAITS);
    this.backends = {
      local: () => local,
      managed: () => this.deps.managedBackend?.() ?? MANAGED_OFF,
      acp: () => this.deps.acpBackend?.() ?? ACP_OFF,
    };
  }

  /**
   * The backend a task's turns run on: the record says, set at spawn. A name
   * it does not know runs locally, as before there was a table. A local task
   * whose session the manager builds on OpenCode gets that runtime's traits.
   */
  backendFor(record: TaskRef): TaskBackend {
    const pick = Object.hasOwn(this.backends, record.backend ?? "local") ? this.backends[record.backend ?? "local"] : this.backends.local;
    if (pick === this.backends.local && this.runsOnOpencode(record)) return this.opencodeLocal;
    return pick();
  }

  /**
   * Is this local task's session built on OpenCode? Asked of the same
   * selector the session manager asks (`deps.opencode.runsTask`), with the
   * model as its turns resolve it. False with no record, and, before anything
   * about the task is read, while the switch is off.
   */
  private runsOnOpencode(record: Pick<SubsessionRecord, "id" | "sessionKey">): boolean {
    const opencode = this.deps.opencode;
    if (!opencode?.enabled()) return false;
    const full: Pick<SubsessionRecord, "parentKey" | "model"> | undefined = "parentKey" in record && typeof record.parentKey === "string"
      ? record as Pick<SubsessionRecord, "parentKey" | "model">
      : this.host.safeGet(record.id);
    if (!full) return false;
    return opencode.runsTask({ sessionKey: record.sessionKey, parentKey: full.parentKey, model: this.host.modelOf(full) });
  }
}
