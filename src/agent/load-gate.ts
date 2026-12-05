import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { cpus, loadavg, totalmem } from "node:os";
import type { LoadGateConfig } from "../config.js";
import { log } from "../logger.js";

export type { LoadGateConfig };

/**
 * The load gate: while the machine is overloaded, the work nobody is waiting
 * on waits. A sub-session's own turns (a start, a continue, a check-back, a
 * note from the main session) and recurring cron runs on the owner's
 * sessions are put off; the owner's messages, the owner's own conversation
 * and one-shot reminders are not. When the load comes back down, what waited
 * goes on by itself.
 *
 * Why: the work Tomo hands out (several sub-sessions building and running
 * simulators at once) can drive a 16 GB machine into swap until everything,
 * the daemon's own event loop included, stalls for minutes. Starting more of
 * it then only digs deeper.
 *
 * Overloaded means either:
 * - the 1-minute load average per core is at least `maxLoadPerCore`, or
 * - free swap is under `minSwapFreeMb` while a lot of swap is in use (at
 *   least a quarter of physical memory). macOS grows swap a file at a time,
 *   so a little swap in use often shows little free; that alone is not
 *   pressure.
 * It stays overloaded until the load is under 75% of the threshold and
 * swap free is back over 1.5× its threshold, so it does not flap at the edge.
 *
 * The reading is sampled in the background (`intervalMs`), never on the
 * caller's path: a gate that blocks on `sysctl` under load would be one more
 * thing that stalls.
 */

export interface LoadReading {
  /** 1-minute load average divided by the core count. */
  loadPerCore: number;
  /** Swap in use and free, MB; undefined where it cannot be read. */
  swapUsedMb?: number;
  swapFreeMb?: number;
}

/** Leaving the overloaded state needs this much headroom below the thresholds. */
const LOAD_RECOVER_FACTOR = 0.75;
const SWAP_RECOVER_FACTOR = 1.5;
/** Swap free counts only while at least this share of physical memory is swapped out. */
const SWAP_IN_USE_SHARE = 0.25;
export const LOAD_SAMPLE_MS = 30_000;

/**
 * Why the machine is (still) overloaded, or null. `was`: whether it was
 * overloaded at the last reading (the way back needs headroom).
 */
export function overloadReason(reading: LoadReading, cfg: LoadGateConfig | undefined, was: boolean, ramMb: number): string | null {
  if (!cfg?.enabled) return null;
  const loadLimit = was ? cfg.maxLoadPerCore * LOAD_RECOVER_FACTOR : cfg.maxLoadPerCore;
  const reasons: string[] = [];
  if (cfg.maxLoadPerCore > 0 && Number.isFinite(reading.loadPerCore) && reading.loadPerCore >= loadLimit) {
    reasons.push(`load ${reading.loadPerCore.toFixed(1)} per core (limit ${cfg.maxLoadPerCore})`);
  }
  if (cfg.minSwapFreeMb > 0 && reading.swapFreeMb !== undefined && reading.swapUsedMb !== undefined
    && reading.swapUsedMb >= ramMb * SWAP_IN_USE_SHARE) {
    const swapLimit = was ? cfg.minSwapFreeMb * SWAP_RECOVER_FACTOR : cfg.minSwapFreeMb;
    if (reading.swapFreeMb < swapLimit) {
      reasons.push(`swap ${Math.round(reading.swapUsedMb)} MB used, ${Math.round(reading.swapFreeMb)} MB free (limit ${cfg.minSwapFreeMb} MB)`);
    }
  }
  return reasons.length > 0 ? reasons.join("; ") : null;
}

export interface LoadGateOptions {
  /** Undefined (a config without the section) counts as off. */
  config: () => LoadGateConfig | undefined;
  read: () => Promise<LoadReading>;
  ramMb?: number;
  intervalMs?: number;
  /** Called on every change of state (after it is logged). */
  onChange?: (overloaded: boolean, reason: string | null) => void;
}

export class LoadGate {
  private reason: string | null = null;
  private timer?: NodeJS.Timeout;
  private sampling = false;
  private readonly ramMb: number;
  private readonly listeners: Array<(overloaded: boolean, reason: string | null) => void> = [];

  constructor(private readonly opts: LoadGateOptions) {
    this.ramMb = opts.ramMb ?? totalmem() / (1024 * 1024);
    if (opts.onChange) this.listeners.push(opts.onChange);
  }

  /** Why work is being put off right now, or null (also null while the gate is off). */
  overloaded(): string | null {
    return this.opts.config()?.enabled ? this.reason : null;
  }

  /** Be told when the state changes (`false`: the load came back down). */
  onChange(listener: (overloaded: boolean, reason: string | null) => void): void {
    this.listeners.push(listener);
  }

  start(): void {
    if (this.timer) return;
    void this.sample();
    this.timer = setInterval(() => void this.sample(), this.opts.intervalMs ?? LOAD_SAMPLE_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Take one reading and update the state. Never throws. */
  async sample(): Promise<void> {
    if (this.sampling) return;
    this.sampling = true;
    try {
      await this.sampleOnce();
    } catch (err) {
      log.warn({ err }, "Load gate sample failed; keeping the last state");
    } finally {
      this.sampling = false;
    }
  }

  private async sampleOnce(): Promise<void> {
    const cfg = this.opts.config();
    let reading: LoadReading;
    try {
      reading = await this.opts.read();
    } catch (err) {
      log.debug({ err }, "Load reading failed; keeping the last state");
      return;
    }
    const was = this.reason !== null;
    const next = overloadReason(reading, cfg, was, this.ramMb);
    this.reason = next;
    if ((next !== null) === was) return;
    if (next) log.warn({ reading, reason: next }, "Machine overloaded: putting off sub-session turns and recurring cron runs (the owner's messages go on)");
    else log.info({ reading }, "Machine load back to normal: resuming sub-session turns and cron runs");
    for (const l of this.listeners) {
      try { l(next !== null, next); } catch (err) { log.warn({ err }, "Load gate listener failed"); }
    }
  }
}

// ---------------------------------------------------------------------------
// The real machine
// ---------------------------------------------------------------------------

/** `sysctl -n vm.swapusage` → "total = 14336.00M  used = 13400.25M  free = 935.75M  (encrypted)". */
export function parseDarwinSwap(text: string): { usedMb: number; freeMb: number } | undefined {
  const num = (name: string): number | undefined => {
    const m = new RegExp(`${name}\\s*=\\s*([\\d.]+)([KMGT])`).exec(text);
    if (!m) return undefined;
    const scale: Record<string, number> = { K: 1 / 1024, M: 1, G: 1024, T: 1024 * 1024 };
    return Number(m[1]) * scale[m[2]!]!;
  };
  const usedMb = num("used");
  const freeMb = num("free");
  return usedMb !== undefined && freeMb !== undefined ? { usedMb, freeMb } : undefined;
}

/** /proc/meminfo's SwapTotal and SwapFree (kB). */
export function parseLinuxSwap(text: string): { usedMb: number; freeMb: number } | undefined {
  const kb = (name: string) => {
    const m = new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, "m").exec(text);
    return m ? Number(m[1]) : undefined;
  };
  const total = kb("SwapTotal");
  const free = kb("SwapFree");
  return total !== undefined && free !== undefined ? { usedMb: (total - free) / 1024, freeMb: free / 1024 } : undefined;
}

function sysctl(name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/usr/sbin/sysctl", ["-n", name], { encoding: "utf8", timeout: 10_000 }, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

export async function readSystemLoad(): Promise<LoadReading> {
  const cores = Math.max(1, cpus().length);
  const reading: LoadReading = { loadPerCore: loadavg()[0]! / cores };
  let swap: { usedMb: number; freeMb: number } | undefined;
  try {
    if (process.platform === "darwin") swap = parseDarwinSwap(await sysctl("vm.swapusage"));
    else if (process.platform === "linux") swap = parseLinuxSwap(await readFile("/proc/meminfo", "utf8"));
  } catch (err) {
    log.debug({ err }, "Could not read swap usage");
  }
  if (swap) {
    reading.swapUsedMb = swap.usedMb;
    reading.swapFreeMb = swap.freeMb;
  }
  return reading;
}
