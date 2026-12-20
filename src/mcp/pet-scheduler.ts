import { joinText, ownerT, type OwnerText } from "../i18n/index.js";
import { petStageLabel } from "./pet-labels.js";
import { PetStore, PetUnreadableError } from "./pet-store.js";
import { log } from "../logger.js";
import type { Agent } from "../agent.js";

const TICK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

export class PetScheduler {
  private agent: Agent;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** One warn per streak for a pet.json that cannot be read. */
  private unreadableLogged = false;

  constructor(agent: Agent) {
    this.agent = agent;
  }

  start(): void {
    log.info("Pet scheduler started");
    this.safeTick();
    this.timer = setInterval(() => this.safeTick(), TICK_INTERVAL_MS);
    // A toy pet must never hold the process open past shutdown (as the MCP
    // OAuth sweep in agent/maintenance.ts).
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    log.info("Pet scheduler stopped");
  }

  /**
   * `tick()` writes to disk (PetStore.save -> mkdirSync + writeFileAtomicSync),
   * which throws on ENOSPC/EACCES/EROFS. Uncaught, that throw propagates out of
   * a setInterval callback with no listener above it and terminates the daemon:
   * every channel and live session would die because a toy pet could not write
   * its state file. Contain it here.
   */
  private safeTick(): void {
    try {
      this.tick();
    } catch (err) {
      log.warn({ err }, "Pet scheduler tick failed");
    }
  }

  private tick(): void {
    const store = new PetStore();
    let state;
    try {
      state = store.load();
    } catch (err) {
      if (!(err instanceof PetUnreadableError)) throw err;
      // Left alone: a tick would save over the pet it could not read.
      if (!this.unreadableLogged) {
        this.unreadableLogged = true;
        log.warn({ err, file: err.petPath }, "Pet scheduler: pet.json could not be read; skipping ticks until it can");
      }
      return;
    }
    this.unreadableLogged = false;
    if (!state) return;

    const prevStage = state.stage;
    const prevHealth = Math.round(state.health);
    const prevRecovering = state.recovering;
    state = store.tick(state);
    store.save(state);

    const t = ownerT("notices");
    const name = state.name;
    const alerts: OwnerText[] = [];
    if (state.stage !== prevStage) {
      alerts.push(t("pet.evolved", { name, stage: petStageLabel(ownerT("commands"), state.stage) }));
    }
    if (state.hunger < 20) {
      alerts.push(t("pet.hungry", { name, hunger: Math.round(state.hunger) }));
    }
    if (Math.round(state.health) < prevHealth - 5) {
      alerts.push(t("pet.healthDropped", { name, health: Math.round(state.health) }));
    }
    if (!prevRecovering && state.recovering) {
      alerts.push(t("pet.collapsed", { name }));
    }
    if (prevRecovering && !state.recovering) {
      alerts.push(t("pet.recovered", { name }));
    }
    if (state.happiness < 20) {
      alerts.push(t("pet.unhappy", { name }));
    }

    if (alerts.length > 0) {
      const message = joinText(alerts);
      log.info({ pet: state.name }, "Pet alert: %s", message);
      this.agent.sendNotification(message).catch((err) => {
        log.warn({ err }, "Pet scheduler: failed to send notification");
      });
    }
  }
}
