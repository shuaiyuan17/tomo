import { execFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { isRecord } from "../is-record.js";
import { resolveClaudeExecutable } from "./claude-login.js";
import { CODEX_CHATGPT_AUTH_ARGS, withCodexLoginHome } from "./codex-login-home.js";
import { usageWindows } from "./usage-format.js";

export type SubscriptionProvider = "claude" | "codex";
export type ProviderWindow = "five_hour" | "weekly";
export interface ProviderQuota {
  provider: SubscriptionProvider;
  state: "available" | "exhausted" | "unknown";
  windows: { kind: ProviderWindow; percent: number; resetsAt?: number }[];
  profiles?: { name: string; state: ProviderQuota["state"]; selected: boolean; windows: ProviderQuota["windows"] }[];
  observedAt?: number;
}

const PROVIDERS: readonly SubscriptionProvider[] = ["claude", "codex"];
const POLL_MS = 5 * 60_000;
const TIMEOUT_MS = 20_000;
const MAX_OUTPUT = 512_000;
const unknown = (provider: SubscriptionProvider): ProviderQuota => ({ provider, state: "unknown", windows: [] });

export function claudeProviderQuota(data: unknown): ProviderQuota {
  const quota = unknown("claude");
  if (!isRecord(data) || data.rate_limits_available !== true || !isRecord(data.rate_limits)) return quota;
  for (const row of usageWindows(data.rate_limits)) {
    if (row.scoped || row.percent === null || row.percent < 0 || row.percent > 100) continue;
    const kind = row.kind ?? row.id;
    if (kind !== "session" && kind !== "weekly_all" && kind !== "five_hour" && kind !== "seven_day") continue;
    quota.windows.push({ kind: row.group === "session" ? "five_hour" : "weekly", percent: row.percent,
      ...(row.resetsAt !== null ? { resetsAt: row.resetsAt } : {}) });
  }
  if (quota.windows.some((w) => w.percent === 100)) quota.state = "exhausted";
  else if (new Set(quota.windows.map((w) => w.kind)).size === 2) quota.state = "available";
  return quota;
}

/** Claude Code handles its existing login. get_usage starts no model turn and skips scanning local transcripts. */
export function readClaudeProviderQuota(binary = resolveClaudeExecutable()): Promise<ProviderQuota> {
  return new Promise((resolve) => {
    const child = execFile(binary, ["-p", "--safe-mode", "--no-session-persistence", "--input-format", "stream-json",
      "--output-format", "stream-json", "--verbose"], { cwd: tmpdir(), timeout: TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT }, (err, stdout) => {
      if (!err) {
        try {
          for (const line of stdout.trim().split("\n")) {
            const frame: unknown = JSON.parse(line);
            if (isRecord(frame) && frame.type === "control_response" && isRecord(frame.response)
              && frame.response.request_id === "quota" && frame.response.subtype === "success") {
              return resolve(claudeProviderQuota(frame.response.response));
            }
          }
        } catch { /* malformed or unsupported protocol: no verified quota */ }
      }
      resolve(unknown("claude"));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end('{"type":"control_request","request_id":"quota","request":{"subtype":"get_usage","skip_behaviors":true}}\n');
  });
}

interface ClaudeProfileRow {
  profile: { name: string; configDir: string };
  state: ProviderQuota["state"];
  observedAt?: number;
  fiveHour?: { percent: number; resetsAt?: number };
  weekly?: { percent: number; resetsAt?: number };
}
interface ClaudeProfileMonitor {
  forTurn(): Promise<ClaudeProfileRow["profile"] | undefined>;
  rows(): ClaudeProfileRow[];
}

// Installations that support auth.profiles supply this module. Use the same
// live monitor as their Claude turns, including each account's SDK rejections.
async function configuredProfileMonitor(): Promise<ClaudeProfileMonitor | undefined> {
  const modulePath = "./subscription-profiles.js";
  const profiles = await import(modulePath) as { getSubscriptionProfileMonitor(): ClaudeProfileMonitor | undefined };
  return profiles.getSubscriptionProfileMonitor();
}

export async function readConfiguredClaudeProviderQuota(profiles: unknown, deps: {
  load?: () => Promise<ClaudeProfileMonitor | undefined>;
  readDefault?: () => Promise<ProviderQuota>;
} = {}): Promise<ProviderQuota> {
  if (profiles === undefined) return (deps.readDefault ?? readClaudeProviderQuota)();
  if (!Array.isArray(profiles) || profiles.length !== 2 || !profiles.every((p) =>
    isRecord(p) && typeof p.name === "string" && typeof p.configDir === "string")) return unknown("claude");
  const unavailable: ProviderQuota = {
    ...unknown("claude"), profiles: profiles.map(({ name }) => ({ name, selected: false, state: "unknown", windows: [] })),
  };
  try {
    const monitor = await (deps.load ?? configuredProfileMonitor)();
    if (!monitor) return unavailable;
    const selected = await monitor.forTurn();
    const rows = monitor.rows();
    if (rows.length !== profiles.length || rows.some((r, i) =>
      r.profile.name !== profiles[i].name || r.profile.configDir !== profiles[i].configDir)) return unavailable;
    const views = rows.map((r) => ({
      name: r.profile.name, state: r.state, selected: r.profile.configDir === selected?.configDir && r.state === "available",
      windows: rowForProfile(r).windows,
    }));
    const active = rows.find((r) => r.profile.configDir === selected?.configDir && r.state === "available");
    if (!active && !rows.every((r) => r.state === "exhausted")) return { ...unknown("claude"), profiles: views };
    // Both exhausted: display the account that can recover first. Never mix
    // the session window of one subscription with the week of another.
    const recovery = (r: ClaudeProfileRow) => Math.max(...[r.fiveHour, r.weekly]
      .filter((w) => w?.percent === 100).map((w) => w?.resetsAt ?? Infinity));
    const account = active ?? (recovery(rows[0]) <= recovery(rows[1]) ? rows[0] : rows[1]);
    return { ...rowForProfile(account), profiles: views };
  } catch { return unavailable; } // Configured accounts must never fall back to the default login.
}

function rowForProfile(row: ClaudeProfileRow): ProviderQuota {
  const windows: ProviderQuota["windows"] = [];
  if (row.fiveHour) windows.push({ kind: "five_hour", ...row.fiveHour });
  if (row.weekly) windows.push({ kind: "weekly", ...row.weekly });
  return { provider: "claude", state: row.state, windows, ...(row.observedAt === undefined ? {} : { observedAt: row.observedAt }) };
}

export function codexProviderQuota(data: unknown): ProviderQuota {
  const quota = unknown("codex");
  if (!isRecord(data)) return quota;
  // Some accounts have separate buckets for reviews or specific models. Only
  // the general Codex bucket describes ordinary main-conversation work.
  const byId = data.rateLimitsByLimitId;
  const general = data.rateLimits;
  const bucket = isRecord(byId) ? byId.codex ?? (isRecord(general) && general.limitId === "codex" ? general : undefined) : general;
  if (!isRecord(bucket) || (bucket.limitId != null && bucket.limitId !== "codex")) return quota;
  for (const w of [bucket.primary, bucket.secondary]) {
    if (!isRecord(w) || typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100) continue;
    // Primary can be weekly, and some subscriptions only have one window.
    const duration = w.windowDurationMins;
    if (duration !== 300 && duration !== 10_080) continue;
    quota.windows.push({ kind: duration === 300 ? "five_hour" : "weekly", percent: w.usedPercent,
      ...(typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt) ? { resetsAt: w.resetsAt * 1000 } : {}) });
  }
  // Workspace spending or administration is different from a user's ordinary
  // included quota. This command never buys credits or treats them as capacity.
  if (bucket.spendControlReached === true || (bucket.rateLimitReachedType != null && bucket.rateLimitReachedType !== "rate_limit_reached")) return quota;
  if (bucket.rateLimitReachedType === "rate_limit_reached" || quota.windows.some((w) => w.percent === 100)) quota.state = "exhausted";
  else if (data.ordinaryUsageAllowed === true) quota.state = "available";
  else if (!("ordinaryUsageAllowed" in data) && quota.windows.length > 0) quota.state = "available"; // older protocol
  return quota;
}

/** Only initialize, account/read, and account/rateLimits/read. The CLI owns its login, and no email or account id leaves this reader. */
export async function readCodexProviderQuota(binary = "codex"): Promise<ProviderQuota> {
  try {
    return await withCodexLoginHome(({ cwd, env }) => readCodexQuotaStdio(binary, cwd, env)) ?? unknown("codex");
  } catch { return unknown("codex"); }
}

function readCodexQuotaStdio(binary: string, cwd: string, env: NodeJS.ProcessEnv): Promise<ProviderQuota> {
  return new Promise((resolve) => {
    const child = spawn(binary, ["app-server", ...CODEX_CHATGPT_AUTH_ARGS, "--listen", "stdio://"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
    let done = false;
    let result = unknown("codex");
    let expected = 1;
    let bytes = 0;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value = unknown("codex")) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      result = value;
      child.stdin.end(); // EOF lets the app-server shut down normally.
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
      killTimer.unref();
    };
    const timer = setTimeout(finish, TIMEOUT_MS);
    const send = (frame: object) => child.stdin.write(JSON.stringify(frame) + "\n");
    child.stdin.on("error", () => finish());
    child.once("error", () => finish());
    child.once("close", () => { clearTimeout(timer); clearTimeout(killTimer); resolve(result); });
    child.stdout.on("data", (chunk: Buffer) => { if ((bytes += chunk.byteLength) > MAX_OUTPUT) finish(); });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (done) return;
      try {
        const frame: unknown = JSON.parse(line);
        if (!isRecord(frame) || frame.id !== expected) return;
        if (!isRecord(frame.result) || frame.error != null) return finish();
        if (expected === 1) {
          send({ method: "initialized" });
          send({ id: ++expected, method: "account/read", params: { refreshToken: false } });
        } else if (expected === 2) {
          if (!isRecord(frame.result.account) || frame.result.account.type !== "chatgpt") return finish();
          send({ id: ++expected, method: "account/rateLimits/read", params: {} });
        } else {
          finish(codexProviderQuota(frame.result));
        }
      } catch { finish(); }
    });
    send({ id: expected, method: "initialize", params: { clientInfo: { name: "tomo", version: "1" }, capabilities: null } });
  });
}

interface MonitorOptions {
  preferred: SubscriptionProvider;
  codexPath?: string;
  /** The Claude reader uses a shared, already-cached profile monitor with per-account SDK rejections. */
  liveClaude?: boolean;
  readClaude?: () => Promise<ProviderQuota>;
  readCodex?: () => Promise<ProviderQuota>;
  now?: () => number;
}

interface Hold { window?: ProviderWindow; resetsAt?: number; generation: number; observedAt: number }

/** Poll both personal subscriptions, even the idle one. Unknown readings never trigger a switch. */
export class ProviderQuotaMonitor {
  private samples = PROVIDERS.map(unknown);
  private holds = new Map<SubscriptionProvider, Map<ProviderWindow | undefined, Hold>>();
  private generation = 0;
  private lastRead?: number;
  private pending?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: MonitorOptions) {}

  private now(): number { return this.options.now?.() ?? Date.now(); }

  rows(): ProviderQuota[] {
    return this.samples.map((sample) => {
      const holds = this.holds.get(sample.provider);
      if (!holds?.size) return sample;
      const row: ProviderQuota = { ...sample, state: "exhausted", windows: [...sample.windows] };
      for (const hold of holds.values()) {
        row.observedAt = Math.max(row.observedAt ?? 0, hold.observedAt);
        if (hold.window) {
          row.windows = row.windows.filter((w) => w.kind !== hold.window);
          row.windows.push({ kind: hold.window, percent: 100, ...(hold.resetsAt ? { resetsAt: hold.resetsAt } : {}) });
        }
      }
      return row;
    });
  }

  select(): SubscriptionProvider | undefined {
    const rows = this.rows();
    const preferred = rows.find((r) => r.provider === this.options.preferred);
    if (preferred?.state === "available") return preferred.provider;
    if (preferred?.state === "exhausted") return rows.find((r) => r.provider !== preferred.provider && r.state === "available")?.provider;
    return undefined;
  }

  async forTurn(): Promise<SubscriptionProvider | undefined> {
    const now = this.now();
    const due = this.rows().some((r) => r.windows.some((w) =>
      w.resetsAt !== undefined && w.percent === 100 && w.resetsAt <= now && w.resetsAt > (this.lastRead ?? -Infinity)));
    if (this.pending || this.lastRead === undefined || now - this.lastRead >= POLL_MS || due) await this.refresh();
    else if (this.options.liveClaude) {
      const latest = await this.readOne("claude", now, this.generation);
      this.samples = this.samples.map((r) => r.provider === "claude" ? latest : r);
    }
    return this.select();
  }

  reject(provider: SubscriptionProvider, window?: ProviderWindow, resetsAt?: number): void {
    if (provider === "claude" && this.options.liveClaude) return; // The account monitor records which profile was rejected.
    const observedAt = this.now();
    if (resetsAt !== undefined && (!Number.isFinite(resetsAt) || resetsAt <= observedAt)) return;
    const holds = this.holds.get(provider) ?? new Map<ProviderWindow | undefined, Hold>();
    const previousReset = holds.get(window)?.resetsAt;
    holds.set(window, { window, resetsAt: Math.max(previousReset ?? 0, resetsAt ?? 0) || undefined,
      observedAt, generation: ++this.generation });
    this.holds.set(provider, holds);
  }

  refresh(): Promise<void> {
    if (!this.pending) this.pending = this.readBoth().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async readBoth(): Promise<void> {
    const started = this.now();
    const generation = this.generation;
    this.samples = await Promise.all(PROVIDERS.map((provider) => this.readOne(provider, started, generation)));
    this.lastRead = started;
  }

  private async readOne(provider: SubscriptionProvider, started: number, generation: number): Promise<ProviderQuota> {
    const read = provider === "claude" ? this.options.readClaude ?? readClaudeProviderQuota
      : this.options.readCodex ?? (() => readCodexProviderQuota(this.options.codexPath));
    let row: ProviderQuota;
    try { row = await read(); } catch { row = unknown(provider); }
    const holds = this.holds.get(provider);
    for (const [window, hold] of holds ?? []) {
      if (hold.generation > generation) continue;
      if ((hold.resetsAt !== undefined && hold.resetsAt <= started) || (hold.resetsAt === undefined && row.state !== "unknown")) holds?.delete(window);
    }
    return { ...row, observedAt: row.observedAt ?? started };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.refresh(); }, POLL_MS);
    this.timer.unref();
    void this.refresh();
  }
  stop(): void { clearInterval(this.timer); this.timer = undefined; }
}
