import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { providerUsageReport } from "../src/agent/provider-usage-report.js";
import {
  claudeProviderQuota, codexProviderQuota, ProviderQuotaMonitor, readClaudeProviderQuota, readCodexProviderQuota, readConfiguredClaudeProviderQuota,
  type ProviderQuota, type SubscriptionProvider,
} from "../src/agent/provider-quotas.js";

const row = (provider: SubscriptionProvider, state: ProviderQuota["state"]): ProviderQuota => ({ provider, state, windows: [] });
const window = (usedPercent: number, windowDurationMins: number) => ({ usedPercent, windowDurationMins, resetsAt: 2_000_000_000 });
const codex = (primary: object, secondary?: object) => ({ limitId: "codex", primary, secondary });

afterEach(() => vi.useRealTimers());

describe("subscription-provider quotas", () => {
  it("reads the ordinary Codex bucket by duration, including a subscription with a weekly-only primary", () => {
    const data = { ordinaryUsageAllowed: true, rateLimits: codex(window(100, 300)), rateLimitsByLimitId: {
      codex: codex(window(5, 10_080)), review: { primary: window(100, 300) },
    } };
    expect(codexProviderQuota(data)).toEqual({ provider: "codex", state: "available", windows: [
      { kind: "weekly", percent: 5, resetsAt: 2_000_000_000_000 },
    ] });
    expect(codexProviderQuota({ rateLimits: codex(window(22, 300), window(100, 10_080)) }).state).toBe("exhausted");
  });

  it("never promotes a missing permission, an unrelated bucket, a workspace spending cap or paid credits to headroom", () => {
    for (const data of [
      { ordinaryUsageAllowed: null, rateLimits: codex(window(25, 300)) },
      { ordinaryUsageAllowed: false, rateLimits: codex(window(25, 300)) },
      { ordinaryUsageAllowed: true, rateLimitsByLimitId: { plan: {} } },
      { ordinaryUsageAllowed: false, rateLimits: { ...codex(window(100, 300)), spendControlReached: true } },
      { ordinaryUsageAllowed: false, rateLimits: { ...codex(window(100, 300)), rateLimitReachedType: "workspace_owner_usage_limit_reached" } },
      { rateLimits: { credits: { hasCredits: true }, primary: window(4, 30) } },
    ]) expect(codexProviderQuota(data).state).toBe("unknown");
    expect(codexProviderQuota({ ordinaryUsageAllowed: false, rateLimits: { rateLimitReachedType: "rate_limit_reached" } }).state).toBe("exhausted");
  });

  it("reports only Claude's account-wide windows at their original precision", () => {
    const limits = [
      { kind: "session", group: "session", percent: 99.6, is_active: true },
      { kind: "weekly_all", group: "weekly", percent: 77 },
      { kind: "weekly_scoped", group: "weekly", percent: 100 },
    ];
    const almost = claudeProviderQuota({ rate_limits_available: true, rate_limits: { limits } });
    expect(almost.state).toBe("available");
    expect(almost.windows[0].percent).toBe(99.6);
    expect(claudeProviderQuota({ rate_limits_available: false, rate_limits: { limits } }).state).toBe("unknown");
    expect(claudeProviderQuota({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 45 } } }).state).toBe("unknown");
    expect(claudeProviderQuota({ rate_limits_available: true, rate_limits: { seven_day: { utilization: 100, utilization_precise: 99.9 } } }).state).toBe("exhausted");
  });

  it("uses the same routable Claude account as the live session and never substitutes the default", async () => {
    const profiles = [{ name: "one", configDir: "/one" }, { name: "two", configDir: "/two" }];
    const rows = [
      { profile: profiles[0], state: "exhausted" as ProviderQuota["state"], weekly: { percent: 100, resetsAt: 2000 } },
      { profile: profiles[1], state: "available" as ProviderQuota["state"], fiveHour: { percent: 21, resetsAt: 1300 } },
    ];
    const readDefault = vi.fn(async () => row("claude", "available"));
    const load = async () => ({ forTurn: async () => rows[1].state === "available" ? profiles[1] : undefined, rows: () => rows });
    const read = () => readConfiguredClaudeProviderQuota(profiles, { load, readDefault });
    const available = await read();
    expect(available).toEqual({ provider: "claude", state: "available", windows: [{ kind: "five_hour", percent: 21, resetsAt: 1300 }],
      profiles: [
        { name: "one", state: "exhausted", selected: false, windows: [{ kind: "weekly", percent: 100, resetsAt: 2000 }] },
        { name: "two", state: "available", selected: true, windows: [{ kind: "five_hour", percent: 21, resetsAt: 1300 }] },
      ],
    });
    expect(JSON.stringify(available)).not.toMatch(/configDir|\/one|\/two/);
    rows[1].state = "exhausted"; rows[1].fiveHour!.percent = 100;
    expect(await read()).toMatchObject({ provider: "claude", state: "exhausted", windows: [{ kind: "five_hour", percent: 100, resetsAt: 1300 }] });
    rows[0].state = "unknown";
    expect(await read()).toMatchObject({ state: "unknown", profiles: [
      { name: "one", state: "unknown", selected: false }, { name: "two", state: "exhausted", selected: false },
    ] });
    expect((await readConfiguredClaudeProviderQuota(profiles, { load: async () => undefined, readDefault })).state).toBe("unknown");
    expect((await readConfiguredClaudeProviderQuota([], { load, readDefault })).state).toBe("unknown");
    expect(readDefault).not.toHaveBeenCalled();
    expect((await readConfiguredClaudeProviderQuota(undefined, { readDefault })).state).toBe("available");
  });

  it("checks the shared account monitor on each turn without re-polling Codex or treating one profile rejection as all of Claude", async () => {
    let state: ProviderQuota["state"] = "available";
    const readClaude = vi.fn(async () => row("claude", state));
    const readCodex = vi.fn(async () => row("codex", "available"));
    const monitor = new ProviderQuotaMonitor({ preferred: "claude", liveClaude: true, readClaude, readCodex });
    expect(await monitor.forTurn()).toBe("claude");
    monitor.reject("claude", "weekly"); // Only one of the two profiles hit its cap.
    expect(await monitor.forTurn()).toBe("claude");
    state = "exhausted"; // The account monitor now confirms both.
    expect(await monitor.forTurn()).toBe("codex");
    state = "unknown";
    expect(await monitor.forTurn()).toBeUndefined();
    expect(readCodex).toHaveBeenCalledTimes(1);
  });

  // Runs in a checkout that includes Claude profile support. The ordinary
  // single-subscription checkout exercises its own path in the tests below.
  it.runIf(existsSync(new URL("../src/agent/subscription-profiles.ts", import.meta.url)))(
    "uses both real profile-monitor rows in the owner's cross-provider report, including after both accounts exhaust",
    async () => {
      const previousAuth = config.auth;
      const dir = mkdtempSync(join(tmpdir(), "tomo-profile-report-"));
      const cli = join(dir, "fixture-cli");
      const profiles = ["Primary", "Standby"].map((name) => ({ name: `Fixture ${name}`, configDir: join(dir, name) }));
      try {
        writeFileSync(cli, [
          "#!/usr/bin/env node",
          "const req = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));",
          `if (!${JSON.stringify(profiles.map((p) => p.configDir))}.includes(process.env.CLAUDE_CONFIG_DIR) || req.request.subtype !== 'get_usage') process.exit(1);`,
          "console.log(JSON.stringify({type:'control_response', response:{request_id:req.request_id,subtype:'success',response:{rate_limits_available:true,rate_limits:{five_hour:{utilization:10},seven_day:{utilization:30}}}}}));",
        ].join("\n"), { mode: 0o700 });
        vi.stubEnv("TOMO_CLAUDE_PATH", cli);
        config.auth = Object.assign({ ...previousAuth, method: "subscription" as const }, { profiles: [profiles[0], profiles[1]] as [typeof profiles[number], typeof profiles[number]] });
        const modulePath = "../src/agent/subscription-profiles.js";
        const { getSubscriptionProfileMonitor } = await import(modulePath);
        const accounts = getSubscriptionProfileMonitor();
        const monitor = new ProviderQuotaMonitor({ preferred: "claude", liveClaude: true,
          readClaude: () => readConfiguredClaudeProviderQuota(profiles), readCodex: async () => row("codex", "available") });
        expect(await monitor.forTurn()).toBe("claude");
        accounts.reject(profiles[0].name, "weekly", Date.now() + 60_000);
        expect(await monitor.forTurn()).toBe("claude");
        expect(monitor.rows()[0].profiles?.map((p) => [p.name, p.selected])).toEqual([["Fixture Primary", false], ["Fixture Standby", true]]);
        accounts.reject(profiles[1].name, "five_hour", Date.now() + 60_000);
        expect(await monitor.forTurn()).toBe("codex");
        const report = providerUsageReport(monitor, Date.now(), "en");
        for (const { name } of profiles) expect(report).toContain(name);
        expect(report).toContain("Codex CLI");
        expect(JSON.stringify(monitor.rows())).not.toContain(dir);
        expect(report).not.toContain(dir);
      } finally {
        config.auth = previousAuth;
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("changes providers only on confirmed exhaustion and switches back when the preferred provider recovers", async () => {
    let claude: ProviderQuota["state"] = "available";
    let codexState: ProviderQuota["state"] = "available";
    const readClaude = vi.fn(async () => row("claude", claude));
    const readCodex = vi.fn(async () => row("codex", codexState));
    const monitor = new ProviderQuotaMonitor({ preferred: "codex", readClaude, readCodex });
    expect(await monitor.forTurn()).toBe("codex");
    expect(await monitor.forTurn()).toBe("codex");
    expect(readCodex).toHaveBeenCalledTimes(1);
    codexState = "unknown";
    await monitor.refresh();
    expect(monitor.select()).toBeUndefined();
    codexState = "exhausted";
    await monitor.refresh();
    expect(monitor.select()).toBe("claude");
    claude = "exhausted";
    await monitor.refresh();
    expect(monitor.select()).toBeUndefined();
    codexState = "available";
    await monitor.refresh();
    expect(monitor.select()).toBe("codex");
  });

  it("samples both concurrently and keeps an in-flight stale read from erasing a later rejection", async () => {
    let time = 1000;
    let next = () => {};
    const readClaude = vi.fn(async () => {
      await new Promise<void>((resolve) => { next = resolve; });
      return row("claude", "available");
    });
    const readCodex = vi.fn(async () => row("codex", "available"));
    const m = new ProviderQuotaMonitor({ preferred: "claude", readClaude, readCodex, now: () => time });
    const first = m.refresh();
    expect(m.refresh()).toBe(first);
    expect(readCodex).toHaveBeenCalledTimes(1);
    m.reject("claude", "weekly", 1250);
    next();
    await first;
    expect(m.select()).toBe("codex");
    const again = m.refresh(); next(); await again;
    expect(m.select()).toBe("codex");
    time = 1251;
    const resumed = m.forTurn(); next();
    expect(await resumed).toBe("claude");
  });

  it("polls during idle periods without overlapping, then stops", async () => {
    vi.useFakeTimers();
    const readClaude = vi.fn(async () => row("claude", "available"));
    const readCodex = vi.fn(async () => row("codex", "available"));
    const monitor = new ProviderQuotaMonitor({ preferred: "claude", readClaude, readCodex });
    monitor.start(); monitor.start();
    await vi.advanceTimersByTimeAsync(300_001);
    expect(readClaude).toHaveBeenCalledTimes(2);
    expect(readCodex).toHaveBeenCalledTimes(2);
    monitor.stop();
    await vi.advanceTimersByTimeAsync(300_001);
    expect(readCodex).toHaveBeenCalledTimes(2);
  });

  it("uses read-only stdio calls on the logged-in CLI; an API key or signed-out CLI never gets a quota request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-codex-quota-"));
    try {
      const cli = join(dir, "test-cli");
      vi.stubEnv("CODEX_HOME", dir);
      vi.stubEnv("OPENAI_API_KEY", "fixture");
      vi.stubEnv("OPENAI_BASE_URL", "https://example.invalid/");
      // A keyring-only login cannot be used by the file-backed turn runner.
      expect((await readCodexProviderQuota(cli)).state).toBe("unknown");
      writeFileSync(join(dir, "auth.json"), "fixture");
      const log = join(dir, "methods");
      const accountFile = join(dir, "type");
      writeFileSync(cli, [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const lines = require('node:readline').createInterface({input:process.stdin});",
        `if (process.argv.slice(2).join(' ') !== 'app-server -c forced_login_method="chatgpt" -c cli_auth_credentials_store="file" --listen stdio://') process.exit(1);`,
        `if (fs.readlinkSync(process.env.CODEX_HOME + '/auth.json') !== ${JSON.stringify(join(dir, "auth.json"))}) process.exit(2);`,
        "if (process.env.OPENAI_BASE_URL || process.env.OPENAI_API_KEY) process.exit(3);",
        "lines.on('line',(line)=>{const r = JSON.parse(line);",
        `fs.appendFileSync(${JSON.stringify(log)},r.method+'\\n');`,
        "if (r.method === 'initialized') return;",
        "let result = {};",
        `if (r.method === 'account/read') { if (r.params.refreshToken !== false) process.exit(1); const t=fs.readFileSync(${JSON.stringify(accountFile)}, 'utf8'); result = {account: t==='none' ? null : {type:t,email:'test@example.invalid'}}; }`,
        "if(r.method==='account/rateLimits/read') result={ordinaryUsageAllowed:true,rateLimits:{limitId:'codex',primary:{usedPercent:5,windowDurationMins:10080}}};",
        "console.log(JSON.stringify({id:r.id,result})); });",
      ].join("\n"), { mode: 0o700 });
      for (const type of ["chatgpt", "apiKey", "none"]) {
        writeFileSync(accountFile, type);
        writeFileSync(log, "");
        const got = await readCodexProviderQuota(cli);
        expect(got.state).toBe(type === "chatgpt" ? "available" : "unknown");
        expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["initialize", "initialized", "account/read",
          ...(type === "chatgpt" ? ["account/rateLimits/read"] : [])]);
        expect(JSON.stringify(got)).not.toContain("example.invalid");
      }

      writeFileSync(cli, [
        "#!/usr/bin/env node",
        "const r=JSON.parse(require('node:fs').readFileSync(0,'utf8'));",
        "if (r.type!=='control_request'||r.request.subtype!=='get_usage'||r.request.skip_behaviors!==true) process.exit(1);",
        "console.log(JSON.stringify({type:'control_response',response:{request_id:r.request_id,subtype:'success',response:{rate_limits_available:true,rate_limits:{five_hour:{utilization:43},seven_day:{utilization:100}}}}}));",
      ].join("\n"));
      expect((await readClaudeProviderQuota(cli)).state).toBe("exhausted");
    } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
  });
});
