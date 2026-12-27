import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readProfileUsage, subscriptionProfileEnv, SubscriptionProfileMonitor } from "../src/agent/subscription-profiles.js";
import { held, PASSED_PROBE, stubCredentialEnv } from "./helpers/credential-env.js";

const primary = { name: "Primary", configDir: "/profiles/one" };
const backup = { name: "Backup", configDir: "/profiles/two" };
const profiles = [primary, backup];
const usage = (session: number, weekly: number) => ({ fiveHour: { percent: session }, weekly: { percent: weekly } });

afterEach(() => vi.useRealTimers());

describe("Claude Code subscription profiles", () => {
  it("honours either window and, for a new conversation, picks the least-used account that has room", async () => {
    const readings = [usage(2, 99), usage(20, 80)];
    const read = vi.fn(async (p: typeof primary) => readings[profiles.indexOf(p)]);
    const m = new SubscriptionProfileMonitor(profiles, { read });
    expect(await m.forTurn()).toEqual(backup); // either window counts: primary's 99% weekly makes it the fuller one
    readings[0] = usage(2, 30);
    await m.refresh();
    expect(m.select()).toEqual(primary);
    readings[0] = usage(100, 4);
    await m.refresh();
    expect(m.select()).toEqual(backup);
    readings[1] = usage(100, 60);
    await m.refresh();
    expect(m.select()).toBeUndefined();
    readings[0] = usage(5, 5);
    await m.refresh();
    expect(m.select()).toEqual(primary);
  });

  it("an account keeps its conversation until it is exhausted AND failover is on; it never moves back on its own", async () => {
    const readings = [usage(100, 10), usage(20, 20)];
    const m = new SubscriptionProfileMonitor(profiles, { read: async (p) => readings[profiles.indexOf(p)] });
    await m.refresh();
    expect(m.choose(primary.name, false)).toEqual(primary); // full, but failover is off: stay
    expect(m.choose(primary.name, true)).toEqual(backup);
    readings[0] = usage(1, 1);
    await m.refresh();
    expect(m.choose(backup.name, true)).toEqual(backup); // primary recovered: no reason to switch back
    expect(m.choose(undefined)).toEqual(primary);        // a new conversation takes the emptier one
  });

  it("an unreadable usage probe never stops work: the current profile is kept and new work still gets one", async () => {
    let primaryFailed = false;
    const read = vi.fn(async (p: typeof primary) => {
      if (p === backup) return usage(0, 0);
      if (primaryFailed) throw new Error("403");
      return { fiveHour: { percent: 2 } };
    });
    const m = new SubscriptionProfileMonitor(profiles, { read });
    expect(await m.forTurn(primary.name, true)).toEqual(primary);
    expect(m.rows()[0]).toMatchObject({ state: "unknown", fiveHour: { percent: 2 } });
    primaryFailed = true;
    await m.refresh();
    expect(m.choose(primary.name, true)).toEqual(primary);
    expect(m.choose(undefined)).toEqual(backup); // readable beats unreadable for new work
    expect(m.rows()[0]).toEqual({ profile: primary, state: "unknown" });
    const none = new SubscriptionProfileMonitor(profiles, { read: async () => { throw new Error("down"); } });
    await none.refresh();
    expect(none.choose(undefined)).toEqual(primary);
  });

  it("spreads new conversations over any number of accounts and skips the full ones", async () => {
    const three = [primary, backup, { name: "Third", configDir: "/profiles/three" }];
    const load = [50, 10, 30];
    const m = new SubscriptionProfileMonitor(three, { read: async (p) => usage(load[three.indexOf(p)], 5) });
    await m.refresh();
    expect(m.choose()).toEqual(backup);
    m.reject(backup.name, "five_hour", Date.now() + 60_000);
    expect(m.choose()).toEqual(three[2]);
    expect(m.choose(backup.name, true)).toEqual(three[2]);
    m.reject("Third", "seven_day", Date.now() + 60_000);
    expect(m.choose()).toEqual(primary);
    m.reject(primary.name, "five_hour", Date.now() + 60_000);
    expect(m.choose()).toBeUndefined();
    expect(m.choose(primary.name, true)).toBeUndefined();
  });

  it("joins parallel samples and keeps a newer rejection across a stale read until a verified reset", async () => {
    const now = vi.fn(() => 1000);
    let unblock: (() => void) | undefined;
    const read = vi.fn(async (p: typeof primary) => {
      if (p === primary) await new Promise<void>((done) => { unblock = done; });
      return usage(10, 20);
    });
    const m = new SubscriptionProfileMonitor(profiles, { now, read });
    const first = m.refresh();
    expect(read).toHaveBeenCalledTimes(2); // The backup starts while the primary probe is outstanding.
    expect(m.refresh()).toBe(first);
    m.reject(primary.name, "seven_day", 2000);
    unblock!();
    await first;
    expect(m.select()).toEqual(backup);
    expect(m.rows()[0].weekly).toEqual({ percent: 100, resetsAt: 2000 });
    const second = m.refresh();
    unblock!();
    await second;
    expect(m.select()).toEqual(backup);
    now.mockReturnValue(2001);
    const next = m.forTurn();
    expect(read).toHaveBeenCalledTimes(6);
    unblock!();
    expect(await next).toEqual(primary);
  });

  it("a conversation on a known account does not wait for any probe when failover is off", async () => {
    const read = vi.fn(() => new Promise<never>(() => {}));
    const m = new SubscriptionProfileMonitor(profiles, { read });
    expect(await m.forTurn(backup.name, false)).toEqual(backup);
    expect(read).not.toHaveBeenCalled();
  });

  it("treats a passed reset followed by no valid reading as unknown", async () => {
    let time = 1000;
    const read = async (p: typeof primary) => p === primary
      ? { fiveHour: { percent: 100, resetsAt: 1500 }, weekly: { percent: 23 } }
      : usage(20, 20);
    const m = new SubscriptionProfileMonitor(profiles, { now: () => time, read });
    expect(await m.forTurn()).toEqual(backup);
    m.reject(primary.name, "five_hour", 1500);
    time = 1600;
    expect(await m.forTurn()).toEqual(backup);
    expect(m.rows()[0].state).toBe("unknown");
  });

  it("does not let an older in-flight sample erase a rejection with no reset timestamp", async () => {
    const m = new SubscriptionProfileMonitor(profiles, { read: async () => usage(0, 0) });
    const pending = m.refresh();
    m.reject(primary.name, "five_hour");
    await pending;
    expect(m.select()).toEqual(backup);
    await m.refresh();
    expect(m.select()).toEqual(primary);
  });

  it("monitors an idle backup on a timer and stops when the daemon stops", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => usage(1, 1));
    const notify = vi.fn();
    const m = new SubscriptionProfileMonitor(profiles, { read });
    m.start(notify);
    m.start(notify);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(read).toHaveBeenCalledTimes(4);
    expect(notify).toHaveBeenCalledTimes(2);
    m.stop();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("keeps transport and model settings but drops inherited provider, endpoint and credential overrides", () => {
    const base = {
      PATH: "/bin", HTTP_PROXY: "http://localhost", ANTHROPIC_MODEL: "sonnet",
      CLAUDE_CODE_OAUTH_TOKEN: "fixture", ANTHROPIC_CUSTOM_HEADERS: "fixture", ANTHROPIC_API_KEY: "fixture",
      CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "fixture", CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_BASE_URL: "http://localhost",
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3", CLAUDE_CONFIG_DIR: "/previous",
    };
    expect(subscriptionProfileEnv(primary, base)).toEqual({
      PATH: "/bin", HTTP_PROXY: "http://localhost", ANTHROPIC_MODEL: "sonnet", CLAUDE_CONFIG_DIR: primary.configDir,
    });
    expect(base.CLAUDE_CONFIG_DIR).toBe("/previous");
    expect(base.ANTHROPIC_API_KEY).toBe("fixture");
  });

  it("reads a profile's usage with its own folder, and none of the inherited names that choose another account or no CLI gets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-profile-env-"));
    const cli = join(dir, "claude");
    writeFileSync(cli, [
      `#!${process.execPath}`,
      `require("node:fs").writeFileSync(${JSON.stringify(join(dir, "env.json"))}, JSON.stringify(process.env));`,
      "console.log(JSON.stringify({type:'control_response',response:{request_id:'usage',subtype:'success',response:{rate_limits_available:true,rate_limits:{seven_day:{utilization:12}}}}}));",
    ].join("\n"), { mode: 0o700 });
    try {
      const { every, profile } = stubCredentialEnv();
      expect(await readProfileUsage(primary, cli)).toEqual({ weekly: { percent: 12 } });
      const seen = JSON.parse(readFileSync(join(dir, "env.json"), "utf8")) as Record<string, string>;
      expect(held(seen, [...every, ...profile])).toEqual([]);
      expect(seen[PASSED_PROBE]).toBe(`probe-fake-${PASSED_PROBE}`);
      expect(seen.CLAUDE_CONFIG_DIR).toBe(primary.configDir);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requests only official structured plan data from the selected CLI process and discards other frames", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-profile-test-"));
    const cli = join(dir, "claude");
    const resets = "2026-07-01T09:00:00.000Z";
    const rateLimits = { five_hour: { utilization: 100, utilization_precise: 99.95, resets_at: resets }, seven_day: { utilization: 31 } };
    const modernLimits = { ...rateLimits, limits: [
      { group: "weekly", kind: "weekly_scoped", percent: 100, scope: { model: { display_name: "Fable" } } },
      { group: "session", kind: "session", percent: 100, scope: { surface: { display_name: "Other" } } },
      { group: "session", kind: "session", percent: 6, is_active: true },
      { group: "weekly", kind: "weekly_all", percent: 88, resets_at: resets },
    ] };
    try {
      writeFileSync(cli, [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const request = JSON.parse(fs.readFileSync(0, 'utf8'));",
        "if (request.type !== 'control_request' || request.request.subtype !== 'get_usage' || !request.request.skip_behaviors) process.exit(1);",
        "if (!process.argv.includes('--safe-mode') || !process.argv.includes('--no-session-persistence')) process.exit(2);",
        // No message from another session reaches it (agent/cross-session-guard.ts).
        "if (process.argv[process.argv.indexOf('--settings') + 1] !== JSON.stringify({ crossSessionInbound: 'refuse' })) process.exit(3);",
        "const emit = (id, data) => console.log(JSON.stringify({type:'control_response',response:{request_id:id,subtype:'success',response:data}}));",
        "emit('irrelevant', {rate_limits_available: true, rate_limits: { five_hour: {utilization: 78} }});",
        "const dir = process.env.CLAUDE_CONFIG_DIR;",
        `const limits = dir === '/modern' ? ${JSON.stringify(modernLimits)} : ${JSON.stringify(rateLimits)};`,
        "emit(request.request_id,{rate_limits_available: dir !== '/profiles/two',rate_limits:limits});",
      ].join("\n"), { mode: 0o700 });
      expect(await readProfileUsage(primary, cli)).toEqual({ fiveHour: { percent: 100, resetsAt: Date.parse(resets) }, weekly: { percent: 31 } });
      expect(await readProfileUsage({ ...primary, configDir: "/modern" }, cli)).toEqual({
        fiveHour: { percent: 6 }, weekly: { percent: 88, resetsAt: Date.parse(resets) },
      });
      expect(await readProfileUsage(backup, cli)).toEqual({});
      writeFileSync(cli, "#!/bin/sh\necho 'invalid json'\n");
      expect(await readProfileUsage(primary, cli)).toEqual({});
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
