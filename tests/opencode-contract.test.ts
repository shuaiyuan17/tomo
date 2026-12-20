// The contract between Tomo and the pinned @opencode/sdk: the REAL package,
// no model, no turn. When the pin in contrib/opencode-runtime moves, this file
// says whether what Tomo's OpenCode runtime is built on is still there: how a
// host is created, how a plugin registers a tool and its hooks, the hook
// names, `sessions.create` with permissions, and the event stream.
//
// The package is not a dependency of tomo-ai, so in a plain `npm test` it is
// not installed and everything here is skipped. CI installs it
// (`npm ci` in contrib/opencode-runtime) and sets TOMO_OPENCODE_CONTRACT=required,
// which turns "not installed" into a failure. To run it by hand against any
// install: TOMO_OPENCODE_RUNTIME_DIR=<dir with node_modules> npx vitest run tests/opencode-contract.test.ts
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { opencodeSdkEntry, OPENCODE_SDK_VERSION } from "../src/runtime/opencode/install.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_DIR = process.env.TOMO_OPENCODE_RUNTIME_DIR || join(REPO_ROOT, "contrib", "opencode-runtime");
const PACKAGES = join(RUNTIME_DIR, "node_modules", "@opencode");
const installed = existsSync(join(PACKAGES, "sdk", "package.json"));

// The slice of the package Tomo calls, written by hand as Tomo's own code will
// write it (src/ never imports the package's types).
interface Registration { dispose: () => Promise<void> }
type Hook = <Event>(name: string, callback: (event: Event) => unknown) => Promise<Registration>;
interface PluginContext {
  tool: {
    transform: (edit: (editor: { namespace: (ns: { name: string; description: string }) => void; add: (tool: Record<string, unknown>) => void }) => void) => Promise<Registration>;
    hook: Hook;
    list: () => Promise<Array<{ id: string }>>;
  };
  session: { hook: Hook };
  permission: { hook: Hook; assert: (input: { sessionID: string; action: string; resources: string[] }) => Promise<void> };
  shell: { hook: Hook };
}
interface Rule { action: string; resource: string; effect: "allow" | "deny" | "ask" }
interface Host {
  sessions: {
    create: (input: Record<string, unknown>) => Promise<{ id: string; permissions?: Rule[] }>;
    get: (input: { sessionID: string }) => Promise<{ id: string }>;
  };
  events: { subscribe: (input?: unknown, options?: { signal?: AbortSignal }) => AsyncIterable<{ type: string }> };
  model: { list: (input: Record<string, unknown>) => Promise<{ data: unknown[] }> };
  close: () => Promise<void>;
}

const NAMESPACE = "tomo-internal";
const PERMISSIONS: Rule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: `${NAMESPACE}_*`, resource: "*", effect: "allow" },
];

/** The developer's real home, whatever HOME says (tests/setup/isolate-home.ts replaced it). */
const REAL_HOME = userInfo().homedir;
const REAL_DIRS = [join(REAL_HOME, ".config", "opencode"), join(REAL_HOME, ".local", "share", "opencode"), join(REAL_HOME, ".cache", "opencode")];
const listing = (dir: string): string[] | null => (existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).sort() : null);

it("the pinned runtime is installed where CI says it must be", () => {
  if (process.env.TOMO_OPENCODE_CONTRACT === "required") expect(installed, `${PACKAGES}/sdk is not installed`).toBe(true);
});

describe.skipIf(!installed)("the pinned @opencode/sdk", () => {
  let tmp = "";
  let host: Host;
  let ctx: PluginContext;
  let session: { id: string; permissions?: Rule[] };
  const registrations: Record<string, Registration> = {};
  const evaluated: Array<{ action: string; effect: string }> = [];
  let denyNext = false;
  const requested: string[] = [];
  const realFetch = globalThis.fetch;
  const realBefore = REAL_DIRS.map(listing);
  const savedEnv = new Map<string, string | undefined>();

  beforeAll(async () => {
    // Under the repo's cache folder like the test home, not the temp dir.
    const cache = join(REPO_ROOT, "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    tmp = mkdtempSync(join(cache, "tomo-opencode-contract-"));
    for (const dir of ["home", "state", "workspace"]) mkdirSync(join(tmp, dir));
    // The package reads its XDG roots when it is imported, so they are set
    // before the first import and never point at the real home.
    const env: Record<string, string> = {
      XDG_DATA_HOME: join(tmp, "xdg", "data"), XDG_CACHE_HOME: join(tmp, "xdg", "cache"),
      XDG_CONFIG_HOME: join(tmp, "xdg", "config"), XDG_STATE_HOME: join(tmp, "xdg", "state"),
      HOME: join(tmp, "home"), OPENCODE_TEST_HOME: join(tmp, "home"),
    };
    for (const [key, value] of Object.entries(env)) {
      savedEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      requested.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return realFetch(input, init);
    }) as typeof fetch;

    const { OpenCode } = await import(pathToFileURL(opencodeSdkEntry(RUNTIME_DIR)).href) as { OpenCode: { create: (options: Record<string, unknown>) => Promise<Host> } };
    expect(typeof OpenCode.create).toBe("function");

    let setupDone: () => void = () => {};
    let setupFailed: (err: unknown) => void = () => {};
    const setup = new Promise<void>((resolve, reject) => { setupDone = resolve; setupFailed = reject; });
    // A plugin is a plain object: Tomo needs nothing from @opencode/plugin to make one.
    const plugin = {
      id: "tomo-host",
      setup: async (context: PluginContext) => {
        try {
          ctx = context;
          registrations.transform = await context.tool.transform((editor) => {
            editor.namespace({ name: NAMESPACE, description: "Tomo's own tools" });
            editor.add({
              name: "ping",
              description: "Answers pong.",
              input: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false },
              options: { namespace: NAMESPACE, codemode: false },
              execute: async () => ({ content: "pong" }),
            });
          });
          registrations["tool execute.before"] = await context.tool.hook("execute.before", () => {});
          registrations["session context"] = await context.session.hook("context", () => {});
          registrations["session title"] = await context.session.hook("title", () => {});
          registrations["permission evaluate"] = await context.permission.hook("evaluate", (event: { action: string; effect: string }) => {
            evaluated.push({ action: event.action, effect: event.effect });
            if (denyNext) event.effect = "deny";
          });
          registrations["shell create.before"] = await context.shell.hook("create.before", () => {});
          setupDone();
        } catch (err) {
          setupFailed(err);
        }
      },
    };

    const config = {
      default_agent: "tomo", update: "disable", share: "disabled", snapshots: false, automations: false,
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
      agents: { tomo: { mode: "primary", description: "Tomo", system: "You are Tomo." } },
    };
    host = await OpenCode.create({
      database: { path: join(tmp, "state", "sessions.db") },
      config: { directory: join(tmp, "state", "config"), project: false, claude: false, content: JSON.stringify(config) },
      instructions: { claude: false },
      fs: { filewatcher: false },
      pty: { root: join(tmp, "state", "pty") },
      events: { persist: false },
      // No download of the model catalog: the host starts from the snapshot in the package.
      models: { fetch: false },
      plugins: [plugin],
      log: { level: "error", emit: () => {} },
    });
    session = await host.sessions.create({ location: { directory: join(tmp, "workspace") }, title: "contract", agent: "tomo", permissions: PERMISSIONS });
    // Plugins are set up when a location is first used, not by `create`.
    await host.model.list({ location: { directory: join(tmp, "workspace") } });
    await Promise.race([setup, new Promise((_, reject) => setTimeout(() => reject(new Error("the plugin's setup did not run within 30 s")), 30_000))]);
  }, 120_000);

  afterAll(async () => {
    await host?.close();
    globalThis.fetch = realFetch;
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it("is the version this build of Tomo names", () => {
    expect(JSON.parse(readFileSync(join(PACKAGES, "sdk", "package.json"), "utf-8")).version).toBe(OPENCODE_SDK_VERSION);
  });

  it("runs a plain-object plugin's setup, and registers a tool under its namespace without Code Mode", async () => {
    expect(typeof registrations.transform.dispose).toBe("function");
    expect((await ctx.tool.list()).map((tool) => tool.id)).toContain(`${NAMESPACE}_ping`);
  });

  it("registers the five hooks Tomo's plugin uses", () => {
    for (const name of ["tool execute.before", "session context", "session title", "permission evaluate", "shell create.before"]) {
      expect(typeof registrations[name]?.dispose, name).toBe("function");
    }
  });

  // Registering proves little by itself: the session, permission and shell
  // domains take any string as a hook name. So the names are also read from
  // the package's own declarations.

  it("still declares those hooks under the names Tomo registers", () => {
    const declared = (file: string, spec: string): string => {
      const text = readFileSync(join(PACKAGES, "plugin", "dist", "promise", file), "utf-8");
      const start = text.indexOf(`export interface ${spec} {`);
      expect(start, `${spec} in ${file}`).toBeGreaterThanOrEqual(0);
      return text.slice(start, text.indexOf("\n}", start));
    };
    expect(declared("tool.d.ts", "ToolHooks")).toMatch(/readonly "execute\.before": \{/);
    expect(declared("session.d.ts", "SessionHooks")).toMatch(/readonly context: /);
    expect(declared("session.d.ts", "SessionHooks")).toMatch(/readonly title: /);
    expect(declared("permission.d.ts", "PermissionHooks")).toMatch(/readonly evaluate: /);
    expect(declared("shell.d.ts", "ShellHooks")).toMatch(/readonly "create\.before": /);
    // The fields the gate hook reads and writes, and the ones the shell hook replaces.
    const before = declared("tool.d.ts", "ToolHooks");
    for (const field of ["tool: string", "readonly codemode: boolean", "readonly sessionID:", "input: unknown"]) expect(before).toContain(field);
    const shell = declared("shell.d.ts", "ShellCreateBefore");
    for (const field of ["command: string", "cwd: string", "env: Record<string, string | undefined>"]) expect(shell).toContain(field);
  });

  it("creates a session with its own permission list, and finds it again by id", async () => {
    expect(session.id).toMatch(/^ses_/);
    expect(session.permissions).toEqual(PERMISSIONS);
    expect((await host.sessions.get({ sessionID: session.id })).id).toBe(session.id);
    await expect(host.sessions.get({ sessionID: "ses_unknown" })).rejects.toThrow(/not found/i);
  });

  it("asks the evaluate hook about an allowed action, lets it deny, and never asks about a denied one", async () => {
    const ask = (action: string) => ctx.permission.assert({ sessionID: session.id, action, resources: ["x"] });
    evaluated.length = 0;
    await ask(`${NAMESPACE}_ping`);
    expect(evaluated).toEqual([{ action: `${NAMESPACE}_ping`, effect: "allow" }]);
    denyNext = true;
    try {
      await expect(ask(`${NAMESPACE}_ping`)).rejects.toThrow();
    } finally {
      denyNext = false;
    }
    // Denied by the session's own list ("deny *"): refused before any hook could say otherwise.
    evaluated.length = 0;
    await expect(ask("shell")).rejects.toThrow(/denied/i);
    expect(evaluated).toEqual([]);
  });

  it("gives the event stream as an async iterable that opens with server.connected", async () => {
    const abort = new AbortController();
    const stream = host.events.subscribe(undefined, { signal: abort.signal });
    expect(typeof stream[Symbol.asyncIterator]).toBe("function");
    const first = await stream[Symbol.asyncIterator]().next();
    expect(first.value?.type).toBe("server.connected");
    abort.abort();
  });

  it("has the calls a turn and a sign-in are made of", () => {
    const at = (path: string) => path.split(".").reduce<unknown>((value, key) => (value !== null && (typeof value === "object" || typeof value === "function") ? Reflect.get(value, key) : undefined), host);
    for (const path of ["sessions.prompt", "sessions.interrupt", "sessions.context", "model.list", "integration.list", "integration.oauth.connect", "integration.oauth.status", "close"]) {
      expect(typeof at(path), path).toBe("function");
    }
  });

  it("starts without the network, and writes nothing under the real home", async () => {
    // It does look for model servers on this machine (LM Studio, Ollama); nothing leaves it.
    expect(requested.filter((url) => !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(url))).toEqual([]);
    expect(existsSync(join(tmp, "state", "sessions.db"))).toBe(true);
    expect(REAL_DIRS.map(listing)).toEqual(realBefore);
  });
});
