// createHost: the options a host is created with (what keeps it to Tomo's
// own folders and config), and the narrow interface it must satisfy.
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHost, hostConfig, missingHostCalls, oneWorkspace, OPENCODE_HOST_CALLS, sessionPermissions } from "../src/runtime/opencode/host.js";
import { callPaths, FakeOpencodeHost } from "./helpers/fake-opencode-host.js";

let stateDir = "";
let workspaceDir = "";
beforeEach(() => {
  stateDir = join(mkdtempSync(join(tmpdir(), "tomo-opencode-host-")), "state");
  workspaceDir = join(stateDir, "..", "workspace");
  mkdirSync(workspaceDir);
});
afterEach(() => { rmSync(join(stateDir, ".."), { recursive: true, force: true }); });

const plugin = { id: "tomo-host", setup: async () => {} };

/** The options createHost hands OpenCode, as far as these tests read them. */
interface CreateOptions extends Record<string, unknown> {
  config: Record<string, unknown> & { content: string };
  log: { level: string; emit(entry: unknown): void };
}

describe("createHost", () => {
  it("creates the host on Tomo's own database, config folder and pty folder, with nothing read from the project or from Claude Code", async () => {
    const created: CreateOptions[] = [];
    const fake = new FakeOpencodeHost();
    const logged: unknown[] = [];
    const host = await createHost({ OpenCode: { create: async (options) => { created.push(options as CreateOptions); return fake; } } }, { stateDir, workspaceDir, plugin, log: (entry) => logged.push(entry) });

    // What comes back is the narrow interface over the host, not the host.
    expect(callPaths(host).sort()).toEqual([...OPENCODE_HOST_CALLS].sort());
    await host.sessions.get({ sessionID: (await host.sessions.create({ location: { directory: workspaceDir } })).id });
    expect(fake.calls.map(([path]) => path)).toEqual(["sessions.create", "sessions.get"]);
    const { config, log, ...rest } = created[0]!;
    expect(rest).toEqual({
      database: { path: join(stateDir, "sessions.db") },
      instructions: { claude: false },
      fs: { filewatcher: false },
      pty: { root: join(stateDir, "pty") },
      events: { persist: false },
      plugins: [plugin],
    });
    expect({ ...config, content: undefined }).toEqual({ directory: join(stateDir, "config"), project: false, claude: false, content: undefined });
    expect(JSON.parse(config.content)).toEqual({
      default_agent: "tomo",
      update: "disable",
      share: "disabled",
      snapshots: false,
      automations: false,
      experimental: { location_idle_timeout: false },
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
      compaction: { auto: false },
      agents: { tomo: { mode: "primary", description: "Tomo", system: "You are Tomo." } },
    });
    expect(log.level).toBe("warn");
    log.emit({ level: "warn", message: "x" });
    expect(logged).toEqual([{ level: "warn", message: "x" }]);
    // The folders are the owner's alone: the database holds the sign-in.
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(existsSync(join(stateDir, "config"))).toBe(true);
  });

  it("configures no MCP server, command, plugin, reference or skill, whatever it is given", () => {
    const config = JSON.parse(hostConfig({ providers: { ollama: { settings: { baseURL: "http://127.0.0.1:1/v1" } } } }));
    expect(Object.keys(config).sort()).toEqual(["agents", "automations", "compaction", "default_agent", "experimental", "permissions", "providers", "share", "snapshots", "update"]);
  });

  it("starts from the bundled model catalog only when asked to", async () => {
    const created: Array<Record<string, unknown>> = [];
    const mod = { OpenCode: { create: async (options: Record<string, unknown>) => { created.push(options); return new FakeOpencodeHost(); } } };
    await createHost(mod, { stateDir, workspaceDir, plugin, log: () => {}, fetchModels: false });
    await createHost(mod, { stateDir, workspaceDir, plugin, log: () => {} });
    expect(created.map((options) => options.models)).toEqual([{ fetch: false }, undefined]);
  });

  it("a log listener that throws does not reach OpenCode", async () => {
    let emit: (entry: unknown) => void = () => {};
    await createHost({ OpenCode: { create: async (options) => { emit = (options.log as CreateOptions["log"]).emit; return new FakeOpencodeHost(); } } }, { stateDir, workspaceDir, plugin, log: () => { throw new Error("logger"); } });
    expect(() => emit({ level: "warn", message: "x" })).not.toThrow();
  });

  it("refuses, and closes, a host that lacks a call Tomo makes", async () => {
    const fake = new FakeOpencodeHost();
    delete (fake.sessions as Partial<typeof fake.sessions>).environment;
    await expect(createHost({ OpenCode: { create: async () => fake } }, { stateDir, workspaceDir, plugin, log: () => {} })).rejects.toThrow("lacks sessions.environment");
    expect(fake.closed).toBe(true);
    expect(missingHostCalls(null)).toEqual([...OPENCODE_HOST_CALLS]);
  });
});

describe("a host runs sessions in one directory", () => {
  it("refuses to create a session, or to list models, for any other directory, before the host hears of it", async () => {
    const fake = new FakeOpencodeHost();
    const host = oneWorkspace(fake, workspaceDir);
    const elsewhere = join(workspaceDir, "..", "elsewhere");
    mkdirSync(elsewhere);
    await expect(host.sessions.create({ location: { directory: elsewhere } })).rejects.toThrow("only, not in");
    await expect(host.sessions.create({ location: { directory: join(workspaceDir, "sub") } })).rejects.toThrow("only, not in");
    await expect(host.sessions.create({} as never)).rejects.toThrow("only, not in");
    await expect(host.model.list({ location: { directory: elsewhere } })).rejects.toThrow("only, not in");
    expect(fake.calls).toEqual([]);
  });

  it("takes the workspace under another spelling of the same directory", async () => {
    const fake = new FakeOpencodeHost();
    const link = join(workspaceDir, "..", "link");
    symlinkSync(workspaceDir, link);
    const host = oneWorkspace(fake, link);
    await host.sessions.create({ location: { directory: `${workspaceDir}/` } });
    await host.model.list({ location: { directory: link } });
    expect(fake.calls.map(([path]) => path)).toEqual(["sessions.create", "model.list"]);
  });

  it("passes every other call through", async () => {
    const fake = new FakeOpencodeHost();
    const host = oneWorkspace(fake, workspaceDir);
    await host.sessions.prompt({ sessionID: "s", text: "hi" });
    await host.sessions.interrupt({ sessionID: "s" });
    await host.sessions.environment({ sessionID: "s", variables: {} });
    host.events.subscribe();
    await host.permission.request.list();
    await host.permission.reply({ sessionID: "s", requestID: "r", decision: "reject" });
    await host.experimental.job.list({});
    await host.experimental.job.cancel({ id: "j" });
    await host.close();
    // A question is listed for the workspace, whatever the caller names.
    expect(fake.calls.find(([path]) => path === "permission.request.list")![1]).toEqual({ location: { directory: workspaceDir } });
    expect(fake.calls.map(([path]) => path)).toEqual(["sessions.prompt", "sessions.interrupt", "sessions.environment", "events.subscribe", "permission.request.list", "permission.reply", "experimental.job.list", "experimental.job.cancel", "close"]);
  });
});

describe("the fake host", () => {
  it("has exactly the calls of the narrow interface", () => {
    expect(callPaths(new FakeOpencodeHost()).sort()).toEqual([...OPENCODE_HOST_CALLS].sort());
  });
});

describe("sessionPermissions", () => {
  it("denies everything first, then puts the named actions at `ask`, never at `allow`", () => {
    expect(sessionPermissions(["shell", "read"])).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "shell", resource: "*", effect: "ask" },
      { action: "read", resource: "*", effect: "ask" },
    ]);
    expect(sessionPermissions([])).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
  });
});
