import { config } from "../config.js";
import { log } from "../logger.js";
import type { RuntimeSession } from "../runtime/session.js";
import { skillsDirSignature, workspaceSkillsDir } from "../workspace/skills-dir.js";
import { withTimeout } from "./with-timeout.js";

/**
 * How long a turn waits for the SDK to reload changed skills before it goes
 * ahead anyway (the reload is then left to finish on its own).
 */
export const SKILLS_RELOAD_WAIT_MS = 5_000;

export interface SessionSkillsDeps {
  /** Is `session` still the key's entry in the manager's map? */
  isCurrent(key: string, session: RuntimeSession): boolean;
}

/**
 * Which state of the workspace skills folder each live session has loaded,
 * and the reload between turns when the folder changed. Owns the fingerprint
 * per session and the one reload that may be out per session.
 */
export class SessionSkills {
  /** The skills-folder fingerprint each live session last loaded (`preTurn`). */
  private readonly skillsLoaded = new WeakMap<RuntimeSession, string | null>();
  /** A reload still out (it outlived SKILLS_RELOAD_WAIT_MS): no second one meanwhile. */
  private readonly skillsReloading = new WeakMap<RuntimeSession, Promise<void>>();

  constructor(private readonly deps: SessionSkillsDeps) {}

  /** The workspace skills folder every session loads from (undefined without a workspace). */
  private dir(): string | undefined {
    const dir = (config as { workspaceDir?: unknown }).workspaceDir;
    return typeof dir === "string" && dir ? workspaceSkillsDir(dir) : undefined;
  }

  /**
   * What a CLI about to start will find in the skills folder (null: not
   * readable); undefined without a workspace. A later change is reloaded
   * between turns (`preTurn`).
   */
  signatureAtStart(): string | null | undefined {
    const dir = this.dir();
    return dir ? skillsDirSignature(dir) : undefined;
  }

  /** The session opened with the folder as `signatureAtStart` saw it. */
  loadedAtStart(session: RuntimeSession, signature: string | null | undefined): void {
    if (signature !== undefined) this.skillsLoaded.set(session, signature);
  }

  /**
   * Before a turn: if the skills folder changed since this session loaded it,
   * ask the SDK to reload skills. Skipped on the first turn; an unreadable
   * folder is no reason. Counts as loaded only once confirmed, so a failure
   * retries next turn; one slower than SKILLS_RELOAD_WAIT_MS is left running
   * (no second starts). Never throws.
   */
  async preTurn(key: string, session: RuntimeSession): Promise<void> {
    try {
      const dir = this.dir();
      // No tooling: the runtime cannot reload skills, so a change is not looked for.
      const tooling = session.tooling;
      if (!tooling || !dir || session.lastResult === null || !this.skillsLoaded.has(session) || this.skillsReloading.has(session)) return;
      const current = skillsDirSignature(dir);
      if (current === null || current === this.skillsLoaded.get(session)) return;
      if (!this.deps.isCurrent(key, session) || !session.isAlive() || session.isBusy()) return;
      const reload = tooling.reloadSkills().then((done) => {
        this.skillsLoaded.set(session, current);
        if (done) log.info({ key }, "Skills folder changed; reloaded the session's skills");
      }, (err: unknown) => {
        log.warn({ key, err }, "Reloading skills failed; the session keeps the skills it had, and it is tried again before the next turn");
      }).finally(() => { this.skillsReloading.delete(session); });
      this.skillsReloading.set(session, reload);
      if (!await withTimeout(reload, SKILLS_RELOAD_WAIT_MS)) log.warn({ key }, "Reloading skills is taking long; starting the turn anyway");
    } catch (err) {
      log.warn({ key, err }, "Pre-turn skills check failed; starting the turn anyway");
    }
  }
}
