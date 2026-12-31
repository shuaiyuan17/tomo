/**
 * While the machine is short of memory, tasks run their shell commands one at
 * a time. The kernel says when that is (`MachineSource.strain`); with memory to
 * spare a command starts at once. This only ever delays: a pressure that cannot
 * be read, an error here and the longest wait all let the command run. The one
 * refusal is at a restart, whose cut would read as the owner's own "no".
 *
 * Only a task's commands wait, and not on a turn that has the owner's words.
 * A command left in the background counts until its call is answered. Nothing
 * is persisted: a wait ends with its turn.
 */
import { log } from "../logger.js";
import type { MachineSource } from "../machine/source.js";
import type { RuntimeSession } from "../runtime/session.js";
import { ALLOW, deny, type GateDecision, type ToolCall, type ToolGate } from "../runtime/tool-gate.js";
import { loadAware } from "./lower-priority.js";

const MAX_WAIT_MS = 30 * 60_000;
/** For the hook the gate runs in: past the longest wait, since the CLI refuses a call whose hook is late (after 600 s unless told). */
export const GATE_TIMEOUT_S = MAX_WAIT_MS / 1000 + 300;
/** How often memory is read while a command waits. */
const POLL_MS = 3_000;
/** How long a restart waits for its refusals to be on record. */
const SETTLE_MS = 2_000;

export const RESTARTING = "Not run: Tomo is restarting. Nobody turned this command down, and no part of it ran. Run it again after the restart.";

export interface CommandQueueDeps {
  strain: MachineSource["strain"];
  /** Has the task a message of the owner's, waiting or in its running turn? */
  hasOwnersWords(key: string): boolean;
  /** A task began or stopped waiting. */
  changed(): void;
}

interface Command {
  key: string;
  /** Aborted once the turn is over, or the runtime took the call back. */
  signals: readonly AbortSignal[];
}
interface Waiting extends Command { until: number; answer(decision: GateDecision): void }

const isGone = (command: Command): boolean => command.signals.some((signal) => signal.aborted);

export class CommandQueue {
  /** In the order they came. */
  private waiting: Waiting[] = [];
  private running: Command[] = [];
  private timer: NodeJS.Timeout | undefined;
  private stopping = false;
  /** Sessions told of the restart whose record does not have it yet. */
  private readonly untold = new Set<string>();
  private allTold: (() => void) | undefined;

  constructor(private readonly deps: CommandQueueDeps) {}

  /** The gate for the shell commands of a task's session. */
  gate(key: string, session: () => RuntimeSession | undefined): ToolGate {
    return async (call) => {
      if (call.kind !== "shell" || !loadAware()) return ALLOW;
      try {
        return await this.admit(key, call, session());
      } catch (err) {
        log.warn({ err, key }, "Could not queue a command for memory; it runs now");
        return ALLOW;
      }
    };
  }

  isWaiting(key: string): boolean {
    return this.waiting.some((command) => command.key === key);
  }

  /** A shell command of the session was answered. */
  finished(key: string): void {
    const at = this.running.findIndex((command) => command.key === key);
    if (at !== -1) this.running.splice(at, 1);
    if (this.untold.delete(key) && this.untold.size === 0) this.allTold?.();
    this.lookIn(0);
  }

  /** Before the sessions close: tell what still waits that it did not run, and why. Resolves once that is on record, or soon. */
  async stop(): Promise<void> {
    this.stopping = true;
    const told = this.waiting.filter((command) => !isGone(command));
    if (told.length === 0) return;
    await new Promise<void>((resolve) => {
      const late = setTimeout(resolve, SETTLE_MS);
      this.allTold = () => { clearTimeout(late); resolve(); };
      for (const command of told) this.untold.add(command.key);
      for (const command of told) this.leave(command, deny(RESTARTING));
    });
  }

  private async admit(key: string, call: ToolCall, session: RuntimeSession | undefined): Promise<GateDecision> {
    if (!session) return ALLOW;
    const command: Command = { key, signals: [session.turnSignal(), ...(call.signal ? [call.signal] : [])] };
    const tight = await this.isTight();
    if (this.deps.hasOwnersWords(key) || (this.waiting.length === 0 && this.hasRoom(tight))) {
      this.running.push(command);
      return ALLOW;
    }
    if (this.stopping) return deny(RESTARTING);
    log.info({ key, ahead: this.waiting.length }, "Short of memory: a task's command waits its turn");
    const resume = session.suspendTimeout();
    try {
      return await new Promise<GateDecision>((answer) => {
        const line = this.waiting.push({ ...command, until: Date.now() + MAX_WAIT_MS, answer });
        if (line === 1) this.lookIn(POLL_MS);
        this.deps.changed();
      });
    } finally {
      resume();
    }
  }

  private async isTight(): Promise<boolean> {
    const { pressure } = await this.deps.strain();
    return pressure === "warning" || pressure === "critical";
  }

  private hasRoom(tight: boolean): boolean {
    this.running = this.running.filter((command) => !isGone(command));
    return !tight || this.running.length === 0;
  }

  /** Out of the queue with its answer; an allowed command is running from here on. */
  private leave(command: Waiting, decision: GateDecision): void {
    this.waiting = this.waiting.filter((one) => one !== command);
    if (decision.allow) this.running.push(command);
    command.answer(decision);
    this.deps.changed();
  }

  private lookIn(ms: number): void {
    clearTimeout(this.timer);
    if (this.waiting.length > 0) this.timer = setTimeout(() => void this.look(), ms);
  }

  /** Let go what no longer has to wait, and the first in line if there is room: one at a time, so that memory shows each before the next. */
  private async look(): Promise<void> {
    try {
      const tight = await this.isTight();
      for (const command of this.waiting) {
        if (isGone(command) || Date.now() >= command.until || this.deps.hasOwnersWords(command.key)) this.leave(command, ALLOW);
      }
      const [first] = this.waiting;
      if (first && this.hasRoom(tight)) this.leave(first, ALLOW);
    } catch (err) {
      log.warn({ err }, "The queue for memory failed; what waited runs now");
      for (const command of this.waiting.splice(0)) command.answer(ALLOW);
    }
    this.lookIn(POLL_MS);
  }
}
