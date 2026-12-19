import type { RuntimeSession } from "../runtime/session.js";
import type { LiveSessionManagerDeps } from "./live-session-manager-deps.js";

/** What of a group's policy is fixed into its session when it is built; each undefined for a key it does not apply to. */
export interface GroupBuiltWith {
  /** `groupTasksOn`: the sub-session tools. */
  tasks: boolean | undefined;
  /** `groupSessionLimits`: Tomo's tools it turns off, file writes. */
  limits: string | undefined;
  /** `groupSessionModel`: the policy's model (null: none). */
  model: string | null | undefined;
}

/**
 * What each group session was built with of its group's policy, so an idle
 * session built with something the policy has since changed can be closed and
 * resumed with the new tool list or model. Owns that record per session; the
 * policy itself is read from the deps each time, never kept.
 */
export class GroupSessionBuild {
  /** Whether a group's session was built with the sub-session tools (`groupTasksOn`), by session. */
  private groupTasksGiven = new WeakMap<RuntimeSession, boolean>();
  /** What else of a group's policy its session was built with (`groupSessionLimits`), by session. */
  private groupLimitsGiven = new WeakMap<RuntimeSession, string>();
  /** The policy model each group session was opened with (`groupSessionModel`). */
  private groupModelGiven = new WeakMap<RuntimeSession, string | null>();

  constructor(private readonly deps: Pick<LiveSessionManagerDeps, "groupTasksOn" | "groupSessionLimits" | "groupSessionModel">) {}

  /** The policy as a session built now for `key` gets it. Read where the session's tools are decided. */
  now(key: string): GroupBuiltWith {
    return {
      tasks: this.deps.groupTasksOn?.(key),
      limits: this.deps.groupSessionLimits?.(key),
      model: this.deps.groupSessionModel?.(key),
    };
  }

  /** `session` was published, built with `built`. */
  record(session: RuntimeSession, built: GroupBuiltWith): void {
    if (built.tasks !== undefined) this.groupTasksGiven.set(session, built.tasks);
    if (built.limits !== undefined) this.groupLimitsGiven.set(session, built.limits);
    if (built.model !== undefined) this.groupModelGiven.set(session, built.model);
  }

  /** The session was built with the sub-session tools, limits or model, and the group's policy now says otherwise. */
  changed(key: string, session: RuntimeSession): boolean {
    if (this.groupTasksGiven.has(session)) {
      const now = this.deps.groupTasksOn?.(key);
      if (now !== undefined && now !== this.groupTasksGiven.get(session)) return true;
    }
    if (this.groupLimitsGiven.has(session)) {
      const now = this.deps.groupSessionLimits?.(key);
      if (now !== undefined && now !== this.groupLimitsGiven.get(session)) return true;
    }
    if (this.groupModelGiven.has(session)) {
      const now = this.deps.groupSessionModel?.(key);
      if (now !== undefined && now !== this.groupModelGiven.get(session)) return true;
    }
    return false;
  }
}
