import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathStamp, pollForChanges } from "./fs-poll.js";
import { log } from "./logger.js";
import { defaultRuntimePaths } from "./runtime-paths.js";
import type { Agent } from "./agent.js";
import { runContinuityScript, type ContinuityScriptConfig } from "./continuity-script.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "./tomo-event.js";
import { watchBus } from "./watch/bus.js";
import { DEFAULT_CONTINUITY_INTERVAL_MS } from "./continuity-defaults.js";

const DEFAULT_TRIGGER_DIR = defaultRuntimePaths.tomoHome;
const TRIGGER_FILE = "continuity.trigger";
/** `tomo continuity` is answered within about this long. */
const TRIGGER_POLL_MS = 1_000;

interface ContinuityRunnerOptions {
  triggerDir?: string;
  intervalMs?: number;
}

function normalizeIntervalMs(intervalMs: number | undefined): number {
  if (intervalMs === undefined) return DEFAULT_CONTINUITY_INTERVAL_MS;
  return Number.isFinite(intervalMs) && intervalMs > 0 ? Math.floor(intervalMs) : DEFAULT_CONTINUITY_INTERVAL_MS;
}

function formatIntervalMs(intervalMs: number): string {
  const minutes = intervalMs / 60_000;
  if (Number.isInteger(minutes)) return `${minutes}m`;
  const seconds = intervalMs / 1_000;
  if (Number.isInteger(seconds)) return `${seconds}s`;
  return `${intervalMs}ms`;
}

async function fetchWeather(city: string): Promise<string | null> {
  try {
    const res = await fetch(`https://wttr.in/${encodeURIComponent(city)}?format=%c+%t+%h+%w`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    return (await res.text()).trim();
  } catch {
    return null;
  }
}

export class ContinuityRunner {
  private agent: Agent;
  private city: string | null;
  private script: ContinuityScriptConfig | null;
  private triggerDir: string;
  private intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopTriggerPoll: (() => void) | null = null;
  /** Last scheduled-tick time; interval fires are lastTickAt + intervalMs. */
  private lastTickAt: number | null = null;

  constructor(
    agent: Agent,
    city?: string | null,
    script?: ContinuityScriptConfig | null,
    options: ContinuityRunnerOptions = {},
  ) {
    this.agent = agent;
    this.city = city ?? null;
    this.script = script ?? null;
    this.triggerDir = options.triggerDir ?? DEFAULT_TRIGGER_DIR;
    this.intervalMs = normalizeIntervalMs(options.intervalMs);
  }

  start(): void {
    log.info({ intervalMs: this.intervalMs }, `Continuity runner started (every ${formatIntervalMs(this.intervalMs)})`);
    this.lastTickAt = Date.now();
    this.timer = setInterval(() => {
      this.lastTickAt = Date.now();
      this.fireAndLog();
    }, this.intervalMs);
    this.watchTrigger();
  }

  /** Approximate time of the next scheduled heartbeat (null when stopped). */
  nextFireAt(): number | null {
    if (!this.timer || this.lastTickAt === null) return null;
    return this.lastTickAt + this.intervalMs;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.stopTriggerPoll?.();
    this.stopTriggerPoll = null;
    log.info("Continuity runner stopped");
  }

  /** A trigger already there at start is not one: only a file written or touched after it fires. */
  private watchTrigger(): void {
    const triggerFile = join(this.triggerDir, TRIGGER_FILE);
    this.stopTriggerPoll = pollForChanges({
      intervalMs: TRIGGER_POLL_MS,
      signature: () => pathStamp(triggerFile),
      onChange: () => {
        if (!existsSync(triggerFile)) return;
        try { unlinkSync(triggerFile); } catch { /* ignore */ }
        log.info("Continuity manually triggered");
        this.fireAndLog();
      },
    });
  }

  /** For the timer and the trigger poll, which cannot await: a heartbeat that throws is logged, not left unhandled. */
  private fireAndLog(): void {
    this.fire().catch((err: unknown) => log.error({ err }, "Continuity heartbeat failed"));
  }

  private async fire(): Promise<void> {
    const now = new Date();
    const timestamp = now.toLocaleString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZoneName: "short",
    });

    let weatherLine = "";
    if (this.city) {
      const weather = await fetchWeather(this.city);
      if (weather) {
        weatherLine = ` Weather outside: ${weather}.`;
      }
    }

    const scriptOutput = this.script ? await runContinuityScript(this.script) : undefined;
    const body = `It is ${timestamp}.${weatherLine} Read CONTINUITY.md. This is free time — reflect, research, or prepare something useful.`;
    // The weather service's answer and the script's output come from outside.
    const compose = (older: readonly string[], leftOut = 0): string => formatTomoEvent(
      "heartbeat",
      neutralizeTomoEventTags(`${body}${scriptOutput !== undefined ? `\n\n${scriptOutput}` : ""}${older.length > 0
        ? `\n\nWhile this session could not take automated turns, earlier heartbeats' script printed (oldest first${leftOut > 0 ? `; ${leftOut} older ${leftOut === 1 ? "one" : "ones"} left out for length` : ""}):\n\n${older.join("\n\n")}`
        : ""}`),
      { ts: now },
    );
    const prompt = compose([]);

    log.info({
      city: this.city,
      weather: weatherLine || "(none)",
      script: this.script?.path ?? "(none)",
    }, "Continuity heartbeat fired");
    watchBus.publish({ type: "heartbeat" });

    try {
      // A script's output may say something once (a reminder, an alert): a
      // newer heartbeat that runs in this one's place carries it, with its time.
      await this.agent.handleContinuity(prompt, scriptOutput !== undefined ? { carry: { text: `[${timestamp}] ${scriptOutput}`, compose } } : {});
      log.info("Continuity heartbeat completed");
    } catch (err) {
      log.error({ err }, "Continuity heartbeat failed");
    }
  }
}
