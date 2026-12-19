import { childEnv } from "../child-env.js";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import type { SubscriptionProfiles } from "../auth.js";
import { config } from "../config.js";
import { isRecord } from "../is-record.js";
import { resolveClaudeExecutable } from "./claude-login.js";
import { CROSS_SESSION_CLI_ARGS } from "./cross-session-guard.js";

export type SubscriptionProfile = SubscriptionProfiles[number];

interface WindowReading {
  percent: number;
  resetsAt?: number;
}

interface ProfileUsage {
  fiveHour?: WindowReading;
  weekly?: WindowReading;
}

export interface SubscriptionProfileRow extends ProfileUsage {
  profile: SubscriptionProfile;
  state: "unknown" | "available" | "exhausted";
  observedAt?: number;
}

const POLL_MS = 5 * 60_000;

// These select a different account, authentication flow, or inference endpoint.
// Keep ordinary transport settings (such as HTTP_PROXY), model options, and the
// rest of the SDK child's environment intact.
const AUTH_OVERRIDES = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY_FD", "ANTHROPIC_API_KEY_FILE_DESCRIPTOR",
  "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_PROFILE",
  "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID", "ANTHROPIC_WORKSPACE_ID",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_API_KEY_FD",
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_OAUTH_TOKEN_FD",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_OAUTH_SCOPES", "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
  "CLAUDE_CODE_REMOTE_SESSION_ID", "CLAUDE_AI_BASE_URL", "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
];

export function subscriptionProfileEnv(profile: SubscriptionProfile, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, CLAUDE_CONFIG_DIR: profile.configDir };
  for (const key of AUTH_OVERRIDES) delete env[key];
  return env;
}

function windowReading(raw: unknown, field: "utilization" | "percent"): WindowReading | undefined {
  if (!isRecord(raw)) return undefined;
  // The CLI's precise percentage can still be below 100 on a blocked account.
  const percent = raw[field];
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) return undefined;
  const reset = typeof raw.resets_at === "string" ? Date.parse(raw.resets_at) : NaN;
  return { percent, ...(Number.isFinite(reset) ? { resetsAt: reset } : {}) };
}

/** Newer rate-limit reports have server-defined rows. A per-model or per-surface cap isn't an exhausted account. */
function profileWindows(limits: Record<string, unknown>): ProfileUsage {
  if (Array.isArray(limits.limits) && limits.limits.length) {
    const rows = limits.limits.filter(isRecord).filter((r) =>
      r.scope == null || (isRecord(r.scope) && r.scope.model == null && r.scope.surface == null));
    return {
      fiveHour: windowReading(rows.find((r) => r.kind === "session" && r.group === "session"), "percent"),
      weekly: windowReading(rows.find((r) => r.kind === "weekly_all" && r.group === "weekly"), "percent"),
    };
  }
  return { fiveHour: windowReading(limits.five_hour, "utilization"), weekly: windowReading(limits.seven_day, "utilization") };
}

function readControlResponse(stdout: string): ProfileUsage {
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const frame: unknown = JSON.parse(line);
    if (!isRecord(frame) || frame.type !== "control_response" || !isRecord(frame.response)) continue;
    const reply = frame.response;
    if (reply.request_id !== "usage" || reply.subtype !== "success" || !isRecord(reply.response)) continue;
    const data = reply.response;
    if (data.rate_limits_available !== true || !isRecord(data.rate_limits)) return {};
    return profileWindows(data.rate_limits);
  }
  return {};
}

/** The bundled CLI's structured get_usage control request. No model turn, transcript scan, token access or localized text parsing. */
export function readProfileUsage(profile: SubscriptionProfile, binary = resolveClaudeExecutable()): Promise<ProfileUsage> {
  return new Promise((resolve) => {
    const args = ["-p", "--safe-mode", "--no-session-persistence", ...CROSS_SESSION_CLI_ARGS, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];
    const child = execFile(binary, args, {
      cwd: tmpdir(), env: subscriptionProfileEnv(profile, childEnv()), timeout: 20_000, killSignal: "SIGKILL", maxBuffer: 512_000,
    }, (err, stdout) => {
      if (err) return resolve({});
      try { resolve(readControlResponse(stdout)); } catch { resolve({}); }
    });
    // An older CLI can exit without reading stdin. Never surface its diagnostics (or echo another frame to the owner).
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify({ type: "control_request", request_id: "usage", request: { subtype: "get_usage", skip_behaviors: true } }) + "\n");
  });
}

type QuotaWindow = "five_hour" | "seven_day";
type ReadingKey = "fiveHour" | "weekly";
interface Rejection { generation: number; observedAt: number; resetsAt?: number }

export class SubscriptionProfileMonitor {
  private readings = new Map<string, ProfileUsage & { observedAt?: number }>();
  private readonly rejections = new Map<string, Map<ReadingKey, Rejection>>();
  private generation = 0;
  private lastRefresh?: number;
  private pending?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly profiles: readonly SubscriptionProfile[],
    private readonly deps: { read?: (profile: SubscriptionProfile) => Promise<ProfileUsage>; now?: () => number } = {},
  ) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  rows(): SubscriptionProfileRow[] {
    return this.profiles.map((profile) => {
      const sample = this.readings.get(profile.name);
      const row: SubscriptionProfileRow = { ...sample, profile, state: "unknown" };
      for (const [key, rejection] of this.rejections.get(profile.name) ?? []) {
        row[key] = { percent: 100, resetsAt: rejection.resetsAt };
        row.observedAt = Math.max(row.observedAt ?? 0, rejection.observedAt);
      }
      if (row.fiveHour?.percent === 100 || row.weekly?.percent === 100) row.state = "exhausted";
      else if (row.fiveHour && row.weekly) row.state = "available";
      return row;
    });
  }

  /**
   * Which profile a conversation uses.
   * - It keeps `current` unless that profile is exhausted and `failover` is on. An unreadable
   *   or unknown reading is never a reason to move (or to block): keep what we have.
   * - A new conversation (or a failover) takes the least-used profile that is not exhausted,
   *   readable ones first, then list order. Only "every profile is exhausted" returns nothing.
   */
  choose(current?: string, failover = false): SubscriptionProfile | undefined {
    const rows = this.rows();
    const own = current === undefined ? undefined : rows.find((r) => r.profile.name === current);
    if (own && (own.state !== "exhausted" || !failover)) return own.profile;
    const load = (r: SubscriptionProfileRow) => Math.max(r.fiveHour?.percent ?? 0, r.weekly?.percent ?? 0);
    const open = rows.filter((r) => r.state !== "exhausted" && r.profile.name !== current);
    const best = [...open.filter((r) => r.state === "available").sort((a, b) => load(a) - load(b)), ...open.filter((r) => r.state === "unknown")][0];
    return best?.profile;
  }

  /** The profile a brand-new conversation would get now (for display). */
  select(): SubscriptionProfile | undefined { return this.choose(); }

  async forTurn(current?: string, failover = false): Promise<SubscriptionProfile | undefined> {
    // Without failover a conversation on a known account keeps it whatever the probe says.
    if (!failover && current !== undefined && this.rows().some((r) => r.profile.name === current)) return this.choose(current, false);
    const now = this.now();
    // A reset is a reason to re-read, never evidence that the window is now free.
    const resetDue = this.rows().some((r) => [r.fiveHour, r.weekly].some((w) =>
      w?.percent === 100 && w.resetsAt !== undefined && w.resetsAt <= now && w.resetsAt > (this.lastRefresh ?? -Infinity)));
    if (this.pending || this.lastRefresh === undefined || now - this.lastRefresh >= POLL_MS || resetDue) await this.refresh();
    return this.choose(current, failover);
  }

  reject(profileName: string, window: QuotaWindow, resetsAt?: number): void {
    const observedAt = this.now();
    if (resetsAt !== undefined && resetsAt <= observedAt) return;
    const key = window === "five_hour" ? "fiveHour" : "weekly";
    const windows = this.rejections.get(profileName) ?? new Map<ReadingKey, Rejection>();
    const existingReset = windows.get(key)?.resetsAt;
    const reset = Math.max(existingReset ?? 0, resetsAt !== undefined && Number.isFinite(resetsAt) ? resetsAt : 0);
    windows.set(key, { observedAt, generation: ++this.generation, ...(reset > 0 ? { resetsAt: reset } : {}) });
    this.rejections.set(profileName, windows);
  }

  refresh(): Promise<void> {
    if (this.pending) return this.pending;
    this.pending = this.readAll().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async readAll(): Promise<void> {
    const started = this.now();
    const generation = this.generation;
    const read = this.deps.read ?? readProfileUsage;
    const samples = await Promise.all(this.profiles.map(async (profile) => {
      try { return await read(profile); } catch { return {}; }
    }));
    this.lastRefresh = started;
    this.readings = new Map(this.profiles.map((profile, i) => {
      const sample = { ...samples[i] };
      for (const key of ["fiveHour", "weekly"] as const) {
        const reset = sample[key]?.resetsAt;
        if (reset !== undefined && reset <= started) delete sample[key];
      }
      const holds = this.rejections.get(profile.name);
      for (const [key, hold] of holds ?? []) {
        // Don't clear a live rejection with an older in-flight probe, a failed read,
        // or contradictory usage before the reset time the SDK itself supplied.
        if (hold.generation > generation) continue;
        const pastReset = hold.resetsAt !== undefined && hold.resetsAt <= started;
        if (pastReset || (hold.resetsAt === undefined && sample[key])) holds?.delete(key);
      }
      return [profile.name, { ...sample, ...(sample.fiveHour || sample.weekly ? { observedAt: started } : {}) }];
    }));
  }

  start(onSample?: () => void): void {
    if (this.timer) return;
    const poll = () => { void this.refresh().then(() => { if (this.timer) onSample?.(); }); };
    this.timer = setInterval(poll, POLL_MS);
    this.timer.unref();
    poll();
  }

  stop(): void { clearInterval(this.timer); this.timer = undefined; }
}

let monitor: SubscriptionProfileMonitor | undefined;
let current: readonly SubscriptionProfile[] | undefined;

/** Shared only inside the daemon/CLI process. The non-profile subscription and API key paths stay lazy. */
export function getSubscriptionProfileMonitor(): SubscriptionProfileMonitor | undefined {
  const profiles = config.auth?.method === "subscription" ? config.auth.profiles : undefined;
  if (current !== profiles) {
    monitor?.stop();
    current = profiles;
    monitor = profiles?.length ? new SubscriptionProfileMonitor(profiles) : undefined;
  }
  return monitor;
}
