import { describe, expect, it, vi } from "vitest";
import {
  parseTailscaleStatus, proxyIsPort, runTailscaleSetup, serveFinding, serveRouteFor,
  type TailscaleSetupDeps,
} from "../src/cli/tailscale-serve.js";
import { runDoctorChecks, type DoctorEnv } from "../src/cli/doctor.js";

const HOST = "test-node.test-tailnet.ts.net";
const ORIGIN = `https://${HOST}`;

/** A fake `tailscale`: state in, the commands it was given recorded. Never the real CLI. */
function fakeTailscale(o: { backend?: string; dns?: string; serve?: object | string; missing?: boolean; serveExit?: number } = {}) {
  let serve: object | string = o.serve ?? {};
  const calls: string[][] = [];
  const status = {
    BackendState: o.backend ?? "Running",
    Self: { DNSName: o.dns ?? `${HOST}.`, UserID: 7 },
    User: { 7: { LoginName: "sam@example.com" } },
  };
  const run = vi.fn(async (command: string, args: string[]) => {
    calls.push(args);
    if (o.missing) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    if (args[0] === "status") return JSON.stringify(status);
    if (args[0] === "serve" && args[1] === "status") return typeof serve === "string" ? serve : JSON.stringify(serve);
    throw new Error(`unexpected ${command} ${args.join(" ")}`);
  });
  const runInteractive = vi.fn(async (_command: string, args: string[]) => {
    calls.push(args);
    if (o.serveExit) return o.serveExit;
    serve = { TCP: { 443: { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: args[2] } } } } };
    return 0;
  });
  return { run, runInteractive, calls };
}

function setup(ts: ReturnType<typeof fakeTailscale>, o: Partial<TailscaleSetupDeps> = {}) {
  const out: string[] = [];
  const saved: string[] = [];
  const deps: TailscaleSetupDeps = {
    port: 9465, webEnabled: true, externalOrigin: null, tailnetPairing: true, tailnetOwner: null,
    run: ts.run, runInteractive: ts.runInteractive, commands: ["/fake/tailscale"],
    confirm: async () => true, assumeYes: false,
    saveExternalOrigin: (origin) => { saved.push(origin); },
    daemonRunning: () => true, webServing: () => true, restart: async () => true,
    accessLinks: () => ["http://127.0.0.1:9465/?t=tomo_web_x", `${ORIGIN}/?t=tomo_web_x`],
    out: (l) => out.push(l), err: (l) => out.push(`ERR ${l}`),
    ...o,
  };
  return { deps, out, saved, text: () => out.join("\n") };
}

describe("reading Tailscale", () => {
  it("status: state, MagicDNS name, owner login", () => {
    expect(parseTailscaleStatus(JSON.stringify({ BackendState: "Running", Self: { DNSName: `${HOST}.`, UserID: 1 }, User: { 1: { LoginName: "a@example.com" } } })))
      .toEqual({ backendState: "Running", host: HOST, login: "a@example.com" });
    expect(parseTailscaleStatus(JSON.stringify({ BackendState: "NeedsLogin", Self: {} }))).toMatchObject({ backendState: "NeedsLogin", host: null });
  });
  it("serve status: background and foreground configs, Funnel, and an empty answer", () => {
    const web = { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9465" } } } };
    expect(serveRouteFor(JSON.stringify({ Web: web }), HOST)).toEqual({ proxy: "http://127.0.0.1:9465", funnel: false, foregroundOnly: false });
    expect(serveRouteFor(JSON.stringify({ Foreground: { abc: { Web: web, AllowFunnel: { [`${HOST}:443`]: true } } } }), HOST)).toEqual({ proxy: "http://127.0.0.1:9465", funnel: true, foregroundOnly: true });
    expect(serveRouteFor("{}", HOST)).toEqual({ proxy: null, funnel: false, foregroundOnly: false });
    expect(serveRouteFor("No serve config\n", HOST)).toEqual({ proxy: null, funnel: false, foregroundOnly: false });
    // Files or text at "/" are taken too: never read as free.
    expect(serveRouteFor(JSON.stringify({ Web: { [`${HOST}:443`]: { Handlers: { "/": { Path: "/srv/site" } } } } }), HOST).proxy).toBe("the files at /srv/site");
    expect(serveRouteFor(JSON.stringify({ Web: { [`${HOST}:443`]: { Handlers: { "/": { Text: "hi" } } } } }), HOST).proxy).toBe("a fixed text reply");
  });
  it("which proxy targets are Tomo's port", () => {
    for (const p of ["http://127.0.0.1:9465", "http://localhost:9465", "127.0.0.1:9465", "9465", "http://127.0.0.1:9465/"]) expect(proxyIsPort(p, 9465)).toBe(true);
    for (const p of ["http://127.0.0.1:3000", "https://127.0.0.1:9465", "http://10.0.0.2:9465", "http://127.0.0.1:9465/app", null]) expect(proxyIsPort(p, 9465)).toBe(false);
  });
});

describe("tomo web --tailscale", () => {
  it("asks first, then sets up Serve, saves web.externalOrigin, restarts, and prints what the iOS app needs", async () => {
    const ts = fakeTailscale();
    const confirm = vi.fn(async (_message: string) => true);
    const s = setup(ts, { confirm });
    expect(await runTailscaleSetup(s.deps)).toBe(0);
    expect(confirm.mock.calls[0][0]).toContain("tailscale serve --bg http://127.0.0.1:9465");
    expect(ts.runInteractive).toHaveBeenCalledWith("/fake/tailscale", ["serve", "--bg", "http://127.0.0.1:9465"]);
    expect(s.saved).toEqual([ORIGIN]);
    expect(s.text()).toContain(`Address for Tomo for iOS: ${ORIGIN}`);
    expect(s.text()).toContain("sign in to Tailscale as sam@example.com");
    expect(s.text()).toContain(`${ORIGIN}/?t=tomo_web_x`);
  });

  it("names the login pairing trusts: web.tailnetOwner, else the node's owner; a tagged node without it can't pair by login", async () => {
    const own = setup(fakeTailscale(), { tailnetOwner: "owner@example.com" });
    await runTailscaleSetup(own.deps);
    expect(own.text()).toContain("sign in to Tailscale as owner@example.com");
    const ts = fakeTailscale();
    ts.run.mockImplementation(async (_c: string, args: string[]) => args[0] === "status"
      ? JSON.stringify({ BackendState: "Running", Self: { DNSName: `${HOST}.`, UserID: 9, Tags: ["tag:server"] }, User: { 9: { LoginName: "tagged-devices" } } })
      : JSON.stringify({ Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9465" } } } } }));
    const tagged = setup(ts);
    await runTailscaleSetup(tagged.deps);
    expect(tagged.text()).toContain("Set web.tailnetOwner");
    expect(tagged.text()).not.toContain("tagged-devices");
  });

  it("offers the restart again when the address is saved but the running Tomo doesn't use it yet", async () => {
    const serving = { serve: { Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9465" } } } } } };
    const confirm = vi.fn(async (_message: string) => true);
    const restart = vi.fn(async () => true);
    const stale = setup(fakeTailscale(serving), { externalOrigin: ORIGIN, confirm, restart, accessLinks: () => ["http://127.0.0.1:9465/?t=tomo_web_x"] });
    expect(await runTailscaleSetup(stale.deps)).toBe(0);
    expect(restart).toHaveBeenCalledTimes(1);
    // A link left by an earlier run, while this daemon's web UI isn't serving: not live.
    const old = setup(fakeTailscale(serving), { externalOrigin: ORIGIN, confirm, restart, webServing: () => false });
    expect(await runTailscaleSetup(old.deps)).toBe(0);
    expect(restart).toHaveBeenCalledTimes(2);
    restart.mockClear();
    // Already in use: nothing to restart.
    const inUse = setup(fakeTailscale(serving), { externalOrigin: ORIGIN, confirm, restart });
    expect(await runTailscaleSetup(inUse.deps)).toBe(0);
    expect(restart).not.toHaveBeenCalled();
  });

  it("changes nothing when the answer is no, or nobody can answer (no terminal) without --yes", async () => {
    for (const answer of [false, null]) {
      const ts = fakeTailscale();
      const s = setup(ts, { confirm: async () => answer });
      expect(await runTailscaleSetup(s.deps)).toBe(1);
      expect(ts.runInteractive).not.toHaveBeenCalled();
      expect(s.saved).toEqual([]);
    }
    const ts = fakeTailscale();
    const s = setup(ts, { confirm: async () => null, assumeYes: true });
    expect(await runTailscaleSetup(s.deps)).toBe(0);
    expect(ts.runInteractive).toHaveBeenCalledTimes(1);
  });

  it("Serve already pointing at Tomo: no change to Tailscale, only the missing externalOrigin", async () => {
    const ts = fakeTailscale({ serve: { Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9465" } } } } } });
    const confirm = vi.fn(async (_message: string) => true);
    const s = setup(ts, { confirm });
    expect(await runTailscaleSetup(s.deps)).toBe(0);
    expect(ts.runInteractive).not.toHaveBeenCalled();
    expect(s.saved).toEqual([ORIGIN]);
    expect(confirm).toHaveBeenCalledTimes(1); // only "restart now?"
  });

  it.each([
    ["not installed", { missing: true }, "isn't installed"],
    ["not signed in", { backend: "NeedsLogin" }, "not signed in"],
    ["turned off", { backend: "Stopped" }, "isn't connected"],
    ["no .ts.net name", { dns: "" }, "MagicDNS"],
    ["Serve sends the address elsewhere", { serve: { Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } } }, "already sends https://test-node.test-tailnet.ts.net to http://127.0.0.1:3000"],
    ["Funnel on", { serve: { AllowFunnel: { [`${HOST}:443`]: true } } }, "Funnel is on"],
    ["files served at the address", { serve: { Web: { [`${HOST}:443`]: { Handlers: { "/": { Path: "/srv/site" } } } } } }, "already sends https://test-node.test-tailnet.ts.net to the files at /srv/site"],
    ["only a foreground serve sends it to Tomo", { serve: { Foreground: { s1: { Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9465" } } } } } } } }, "only until it stops"],
    ["serve fails (HTTPS off for the tailnet)", { serveExit: 1 }, "wasn't set up"],
  ] as const)("%s: one plain sentence, nothing saved", async (_name, state, says) => {
    const ts = fakeTailscale(state);
    const s = setup(ts);
    expect(await runTailscaleSetup(s.deps)).toBe(1);
    expect(s.text()).toContain(says);
    expect(s.saved).toEqual([]);
    if (!("serveExit" in state)) expect(ts.runInteractive).not.toHaveBeenCalled();
  });

  it("the web UI off: says so before touching Tailscale", async () => {
    const ts = fakeTailscale();
    const s = setup(ts, { webEnabled: false });
    expect(await runTailscaleSetup(s.deps)).toBe(1);
    expect(ts.run).not.toHaveBeenCalled();
  });
});

describe("tomo doctor: Tailscale Serve vs web.externalOrigin", () => {
  const route = (proxy: string | null, funnel = false) => ({ kind: "ok" as const, host: HOST, route: { proxy, funnel, foregroundOnly: false } });
  const web = (externalOrigin: string | null) => ({ enabled: true, port: 9465, externalOrigin });

  it("Serve sends the address to Tomo but externalOrigin isn't set: says both iOS paths mislead", () => {
    const f = serveFinding(route("http://127.0.0.1:9465"), web(null));
    expect(f).toMatchObject({ status: "warn", fix: "Run `tomo web --tailscale`" });
    expect(f!.detail).toContain("403 invalid_host");
    expect(f!.detail).toContain("finds no Tomo");
  });
  it("mismatch, Serve not pointing at Tomo, Funnel; quiet when all agree or Tailscale is absent", () => {
    expect(serveFinding(route("http://127.0.0.1:9465"), web("https://other.test-tailnet.ts.net"))?.status).toBe("warn");
    expect(serveFinding(route(null), web(ORIGIN))?.detail).toContain("doesn't send it to Tomo");
    expect(serveFinding(route("http://127.0.0.1:9465", true), web(ORIGIN))?.status).toBe("fail");
    expect(serveFinding(route("http://127.0.0.1:9465"), web(ORIGIN))).toBeNull();
    expect(serveFinding({ kind: "unavailable" }, web(null))).toBeNull();
    expect(serveFinding(route("http://127.0.0.1:9465"), { ...web(null), enabled: false })).toBeNull();
  });
  it("is part of tomo doctor", async () => {
    const env: DoctorEnv = {
      nodeVersion: "v24.1.0", platform: "darwin", darwinMajor: 24, configIssues: [], authMethod: "subscription", authError: null,
      owner: { name: "sam", telegram: [], imessage: [] }, telegramToken: undefined, imessageEnabled: false, imsgCliPath: "imsg", webEnabled: true,
      claudeAuth: async () => ({ kind: "logged-in", method: "Claude account" }), telegramGetMe: async () => ({ kind: "ok", username: "b", id: 1 }),
      imsgVersion: async () => null, chatDbReadError: () => null, terminalApp: "Terminal", daemonPid: null, startupReport: null,
      imessageChecks: null, ignoredDms: { telegram: [] }, webState: null, now: 1,
      autostart: { supported: false, enabled: false, drift: null, reinstallCommand: "" },
      web: { port: 9465, externalOrigin: null },
      tailscaleServe: async () => route("http://127.0.0.1:9465"),
    };
    const results = await runDoctorChecks(env);
    expect(results.find((r) => r.name === "Tailscale Serve")).toMatchObject({ status: "warn", fix: "Run `tomo web --tailscale`" });
  });
});

describe("runTailscaleQuietly", () => {
  it("gives up on its own clock when the CLI ignores SIGTERM", async () => {
    const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { spawnSync } = await import("node:child_process");
    const { runTailscaleQuietly } = await import("../src/cli/tailscale-serve.js");
    const dir = mkdtempSync(join(tmpdir(), "tomo-ts-hang-"));
    const fake = join(dir, "tailscale");
    writeFileSync(fake, "#!/bin/bash\ntrap '' TERM\nwhile true; do sleep 1; done\n");
    chmodSync(fake, 0o755);
    // Its own deadline on a fake clock: the CLI is real, and ignores the SIGTERM execFile's timeout sends.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let error: unknown;
      const settled = runTailscaleQuietly(fake, ["status", "--json"]).then(() => { error = "answered"; }, (err: unknown) => { error = err; });
      await vi.advanceTimersByTimeAsync(6_000);
      // Ended by its own deadline, not by execFile's timeout: that one only sends the SIGTERM this CLI
      // ignores, and then waits for an exit that never comes.
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(`${fake} status --json did not answer`);
      await settled;
    } finally {
      vi.useRealTimers();
      // A deadline that did not fire leaves the CLI running: nothing else would ever stop it.
      spawnSync("pkill", ["-KILL", "-f", dir]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("tomo web --tailscale: every way it ends", () => {
  const failing = (fail: (args: string[]) => boolean) => {
    const ts = fakeTailscale();
    const run = vi.fn(async (command: string, args: string[]) => {
      if (fail(args)) throw new Error("tailscale broke");
      return ts.run(command, args);
    });
    return { ...ts, run };
  };
  const CASES: Array<[string, ReturnType<typeof fakeTailscale>, Partial<TailscaleSetupDeps>]> = [
    ["web off", fakeTailscale(), { webEnabled: false }],
    ["not installed", fakeTailscale({ missing: true }), {}],
    ["no answer from the CLI", failing((args) => args[0] === "status"), {}],
    ["not signed in", fakeTailscale({ backend: "NeedsLogin" }), {}],
    ["stopped", fakeTailscale({ backend: "Stopped" }), {}],
    ["no MagicDNS name", fakeTailscale({ dns: "" }), {}],
    ["serve status unreadable", failing((args) => args[0] === "serve"), {}],
    ["funnel on", fakeTailscale({ serve: { Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9465" } } } }, AllowFunnel: { [`${HOST}:443`]: true } } }), {}],
    ["foreground serve", fakeTailscale({ serve: { Foreground: { a: { Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9465" } } } } } } } }), {}],
    ["serve elsewhere", fakeTailscale({ serve: { Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } } }), {}],
    ["serve exits non-zero", fakeTailscale({ serveExit: 2 }), {}],
    ["daemon stopped, pairing off, origin replaced", fakeTailscale(), { daemonRunning: () => false, tailnetPairing: false, externalOrigin: "https://old.example" }],
    ["restart declined, tagged node", fakeTailscale(), { confirm: async (m) => !m.startsWith("Restart"), tailnetOwner: null, run: undefined }],
    ["restart fails, owner set", fakeTailscale(), { restart: async () => false, tailnetOwner: "boss@example.com" }],
    ["already live", fakeTailscale({ serve: { Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "9465" } } } } } }), { externalOrigin: ORIGIN }],
  ];
  it.each(CASES)("%s", async (_name, ts, o) => {
    const s = setup(ts, Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)));
    const code = await runTailscaleSetup(s.deps);
    expect({ code, out: s.out, saved: s.saved }).toMatchSnapshot();
  });
});
