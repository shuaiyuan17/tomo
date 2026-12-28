// Tomo's own loader, host options, plugin and event pump on the REAL pinned
// @opencode/sdk, with a scripted model server in place of a model
// (tests/helpers/scripted-model-server.ts). It proves what the unit tests
// cannot: that each hook the plugin registers exists under that name in this
// version and FIRES (a hook under a name OpenCode does not know is accepted
// and never called), that a refusal in the gate means the tool did not run,
// and that the fake host the unit tests run on has the real one's shapes.
//
// Skipped when the package is not installed, like tests/opencode-contract.test.ts
// and under the same switches: TOMO_OPENCODE_CONTRACT=required makes "not
// installed" a failure (CI), TOMO_OPENCODE_RUNTIME_DIR points at an install.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTool } from "../src/mcp/define-tool.js";
import { ALLOW, deny, type ToolCall } from "../src/runtime/tool-gate.js";
import {
  BindingRegistry,
  bindingPermissions,
  createHost,
  EventPump,
  loadOpencode,
  OPENCODE_HOST_CALLS,
  sessionShellVariables,
  tomoPlugin,
  type OpencodeHost,
  type PumpItem,
  type SessionBinding,
} from "../src/runtime/opencode/index.js";
import { OPENCODE_SESSION_ENV, OPENCODE_SHELL, type OpencodePluginContext } from "../src/runtime/opencode/plugin.js";
import { DECLARED_HOOKS } from "./helpers/fake-opencode-host.js";
import { SCRIPTED_MODEL, SCRIPTED_PATCH_MODEL, ScriptedModelServer } from "./helpers/scripted-model-server.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_DIR = process.env.TOMO_OPENCODE_RUNTIME_DIR || join(REPO_ROOT, "contrib", "opencode-runtime");
const PACKAGES = join(RUNTIME_DIR, "node_modules", "@opencode");
const installed = existsSync(join(PACKAGES, "sdk", "package.json"));

const REAL_HOME = userInfo().homedir;
const REAL_DIRS = [".config/opencode", ".local/share/opencode", ".local/state/opencode", ".cache/opencode", ".agents"].map((dir) => join(REAL_HOME, dir));
const listing = (dir: string): string[] | null => (existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).sort() : null);

it("the pinned runtime is installed where CI says it must be", () => {
  if (process.env.TOMO_OPENCODE_CONTRACT === "required") expect(installed, `${PACKAGES}/sdk is not installed`).toBe(true);
});

describe.skipIf(!installed)("Tomo's plugin on the pinned @opencode/sdk", () => {
  const model = new ScriptedModelServer();
  const MODEL = { providerID: "ollama", id: SCRIPTED_MODEL };
  const BUILTIN = ["shell", "read", "write", "edit", "patch", "glob", "grep"];
  const PROMPT = ["You are Tomo. CONTRACT-PROMPT-ONE.", "CONTRACT-PROMPT-TWO."];
  const realBefore = REAL_DIRS.map(listing);

  let tmp = "";
  let workspace = "";
  let host: OpencodeHost;
  /** The host as OpenCode gave it, for the calls Tomo's narrow interface leaves out. */
  let raw: { location: { reload(input: { location: { directory: string } }): Promise<unknown> } };
  let plugin: ReturnType<typeof tomoPlugin>;
  let setups = 0;
  let pump: EventPump;
  /** The plugin context as OpenCode passes it, with the calls Tomo's plugin does not use. */
  let ctx: OpencodePluginContext & {
    location: { directory: string };
    tool: { list(): Promise<Array<{ id: string }>> };
    permission: { assert(input: { sessionID: string; action: string; resources: string[] }): Promise<void> };
  };
  const savedShell = process.env.SHELL;
  const noted: Array<{ session: string; text: string }> = [];
  const judged: ToolCall[] = [];
  const backgrounded: string[] = [];
  let refuse: ((call: ToolCall) => string | undefined | Promise<string | undefined>) | undefined;
  let unrouted: string[] = [];
  let regressTimeout: number | undefined;
  let afterTool: ((event: { tool?: unknown }) => void) | undefined;

  const tags: Array<string | undefined> = [];
  const note = (session: string) => defineTool("note_add", "Save a note.", { text: z.string(), tag: z.string().optional() }, async (args) => {
    noted.push({ session, text: args.text });
    tags.push(args.tag);
    return { content: [{ type: "text", text: `saved for ${session}` }] };
  });
  const bindings = new BindingRegistry([note("catalog")]);

  function binding(name: string, over: Partial<SessionBinding> = {}): SessionBinding {
    return {
      workspaceDir: workspace,
      title: `contract ${name}`,
      systemPrompt: () => PROMPT,
      builtinTools: () => BUILTIN,
      hostTools: () => [note(name)],
      gates: () => [{ name: "contract", gate: async (call) => { judged.push(call); const reason = await refuse?.(call); return reason ? deny(reason) : ALLOW; } }],
      barred: () => false,
      shellEnv: () => ({ PATH: process.env.PATH ?? "", HOME: join(tmp, "shell-home"), TOMO_CONTRACT: name }),
      backgroundShell: (id) => { backgrounded.push(id); },
      redactOutput: () => false,
      ...over,
    };
  }

  /** A session created and bound the way a Tomo session will be. */
  async function open(name: string, over: Partial<SessionBinding> = {}, options: { bind?: boolean; environment?: boolean; permissions?: ReturnType<typeof bindingPermissions>; model?: string } = {}): Promise<string> {
    const bound = binding(name, over);
    const session = await host.sessions.create({ location: { directory: workspace }, title: name, agent: "tomo", model: { ...MODEL, id: options.model ?? MODEL.id }, permissions: options.permissions ?? bindingPermissions(bound) });
    if (options.bind !== false) bindings.bind(session.id, bound);
    if (options.environment !== false) await host.sessions.environment({ sessionID: session.id, variables: sessionShellVariables(session.id, bound) });
    return session.id;
  }

  interface Turn { end: string; texts: string[]; tools: Array<{ name: string; ok?: boolean; detail: string }>; ms: number; events: string[] }
  /** One prompt, read through the pump until the execution ends. */
  async function turn(sessionID: string, text: string, during?: (event: PumpItem) => void): Promise<Turn> {
    const events = pump.open(sessionID);
    const started = Date.now();
    const result: Turn = { end: "?", texts: [], tools: [], ms: 0, events: [] };
    const byCall = new Map<string, Turn["tools"][number]>();
    await host.sessions.prompt({ sessionID, text });
    for await (const item of events) {
      during?.(item);
      if (item.kind !== "event") { result.end = item.kind; break; }
      const { type, data = {} } = item.event;
      result.events.push(type);
      if (type === "session.text.ended") result.texts.push(String(data.text));
      else if (type === "session.tool.input.started") { const tool = { name: String(data.name), detail: "" }; byCall.set(String(data.id), tool); result.tools.push(tool); }
      else if (type === "session.tool.success" || type === "session.tool.failed") {
        const tool = byCall.get(String(data.id));
        if (tool) { tool.ok = type === "session.tool.success"; tool.detail = JSON.stringify(data.content ?? data.error ?? data); }
      } else if (type === "session.execution.succeeded") { result.end = "succeeded"; break; }
      else if (type === "session.execution.failed") { result.end = `failed: ${JSON.stringify(data.error)}`; break; }
      else if (type === "session.execution.interrupted") { result.end = "interrupted"; break; }
    }
    result.ms = Date.now() - started;
    return result;
  }

  beforeAll(async () => {
    const cache = join(REPO_ROOT, "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    tmp = realpathSync(mkdtempSync(join(cache, "tomo-opencode-plugin-contract-")));
    workspace = join(tmp, "workspace");
    mkdirSync(workspace);
    process.env.TOMO_CONTRACT_DAEMON_SECRET = "must-not-reach-a-shell";
    // The daemon's own shell, which a command must not run in: not zsh, and on Linux not bash either.
    process.env.SHELL = "/bin/sh";
    const url = await model.start();

    const mod = await loadOpencode({ runtimeDir: RUNTIME_DIR, dataDir: join(tmp, "data") });
    plugin = tomoPlugin(bindings);
    host = await createHost({ OpenCode: { create: async (options) => (raw = await mod.OpenCode.create(options) as typeof raw) } }, {
      stateDir: join(tmp, "state"),
      workspaceDir: workspace,
      // The context is kept for the tests that ask OpenCode directly; setup itself is Tomo's.
      plugin: {
        ...plugin,
        setup: async (context: OpencodePluginContext) => {
          ctx = context as typeof ctx;
          setups += 1;
          const cleanup = await plugin.setup(context);
          // For the tripwire test only: a later hook that undoes what Tomo's shell hook did to the timeout.
          await context.shell.hook("create.before", (event) => { if (regressTimeout !== undefined) (event as { timeout: number }).timeout = regressTimeout; });
          // When a tool has run, after Tomo's own hook of the event and before the next model call.
          await context.tool.hook("execute.after", (event) => { afterTool?.(event as { tool?: unknown }); });
          return cleanup;
        },
      },
      log: () => {},
      providers: { ollama: { settings: { baseURL: `${url}/v1` } } },
      fetchModels: false,
    });
    // Plugins are set up when a location is first used, and the model list fills in after that.
    for (let attempt = 0; ; attempt++) {
      const listed = await host.model.list({ location: { directory: workspace } });
      if (listed.data.some((entry) => entry.providerID === MODEL.providerID && entry.id === MODEL.id)) break;
      if (attempt > 240) throw new Error(`the scripted model was not listed (${listed.data.length} models)`);
      await new Promise((resolve) => setTimeout(resolve, 125));
    }
    await plugin.whenLive(workspace, 60_000);
    pump = new EventPump(host, { onUnrouted: (event) => { if (event.type.startsWith("session.execution.")) unrouted.push(`${event.type} ${String(event.data?.sessionID)}`); } });
    pump.start();
    await pump.whenAttached();
  }, 120_000);

  afterAll(async () => {
    await pump?.stop();
    await host?.close();
    await model.stop();
    delete process.env.TOMO_CONTRACT_DAEMON_SECRET;
    if (savedShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = savedShell;
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it("put the XDG variables back after the import and left the home variable pointing at Tomo's folder", () => {
    expect(process.env.OPENCODE_TEST_HOME).toBe(join(tmp, "data", "home"));
    for (const name of ["XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME"]) expect(process.env[name] ?? "", name).not.toContain(tmp);
    // What OpenCode fixed at import time is under the data dir: its data folder, and its temp folder
    // (it only makes it; generated images would be staged there), which is otherwise `opencode` in the system's.
    expect(existsSync(join(tmp, "data", "xdg", "data", "opencode"))).toBe(true);
    expect(process.env.TMPDIR ?? "").not.toContain(tmp);
    // (The system's own `opencode` temp folder is not looked at: tests/opencode-contract.test.ts imports the
    // package without the loader, in the same CI job, and makes it.)
    expect(existsSync(join(tmp, "data", "tmp", "opencode"))).toBe(true);
  });

  it("is given the location by OpenCode when it is set up, which is how the plugin knows where it is live", () => {
    expect(realpathSync(ctx.location.directory)).toBe(workspace);
    expect(setups).toBe(1);
    expect(plugin.live(workspace)).toBe(true);
    expect(plugin.live(tmp)).toBe(false);
  });

  it("serves the workspace only: another directory is refused before OpenCode sets anything up for it", async () => {
    const other = join(tmp, "other");
    mkdirSync(other);
    await expect(host.sessions.create({ location: { directory: other }, agent: "tomo", model: MODEL, permissions: bindingPermissions(binding("x")) })).rejects.toThrow("only, not in");
    await expect(host.model.list({ location: { directory: other } })).rejects.toThrow("only, not in");
    expect(setups).toBe(1);
  });

  it("gave a host with every call of Tomo's narrow interface", () => {
    const at = (path: string) => path.split(".").reduce<unknown>((value, key) => (value !== null && (typeof value === "object" || typeof value === "function") ? Reflect.get(value, key) : undefined), host);
    for (const path of OPENCODE_HOST_CALLS) expect(typeof at(path), path).toBe("function");
  });

  it("declares, per domain, exactly the hook names the fake context accepts", () => {
    const names = (file: string, spec: string): string[] => {
      const text = readFileSync(join(PACKAGES, "plugin", "dist", "promise", file), "utf-8");
      const start = text.indexOf(`export interface ${spec} {`);
      expect(start, `${spec} in ${file}`).toBeGreaterThanOrEqual(0);
      const body = text.slice(start, text.indexOf("\n}", start));
      return [...body.matchAll(/^ {4}readonly "?([A-Za-z.-]+)"?: /gm)].map((match) => match[1]!);
    };
    expect(names("tool.d.ts", "ToolHooks")).toEqual(DECLARED_HOOKS.tool);
    expect(names("session.d.ts", "SessionHooks")).toEqual(DECLARED_HOOKS.session);
    expect(names("shell.d.ts", "ShellHooks")).toEqual(DECLARED_HOOKS.shell);
    expect(names("permission.d.ts", "PermissionHooks")).toEqual(DECLARED_HOOKS.permission);
  });

  it("checks a hook's name at registration for the tool domain only: elsewhere a wrong name registers and is never called", async () => {
    expect(() => ctx.tool.hook("execute.befor", () => {})).toThrow();
    const wrong = await ctx.session.hook("contxt", () => {});
    await wrong.dispose();
  });

  it("registered the catalog under Tomo's namespace", async () => {
    expect((await ctx.tool.list()).map((tool: { id: string }) => tool.id).filter((id: string) => id.startsWith("tomo-internal_"))).toEqual(["tomo-internal_note_add"]);
  });

  describe("a turn that calls shell", () => {
    let session = "";
    let result: Turn;
    let first = 0;

    beforeAll(async () => {
      session = await open("owner");
      first = model.requests.length;
      model.reply(
        { calls: [{ name: "shell", input: { command: "echo \"$TOMO_CONTRACT\" > shell-out.txt; env > shell-env.txt" } }] },
        { text: "all done" },
      );
      judged.length = 0;
      result = await turn(session, "run it");
    }, 60_000);

    it("runs to its end, through the pump", () => {
      expect(result.end).toBe("succeeded");
      expect(result.texts).toEqual(["all done"]);
      expect(result.tools).toMatchObject([{ name: "shell", ok: true }]);
    });

    it("fired the context hook on every model call: the system prompt is the binding's alone, and only the binding's tools are offered", () => {
      expect(model.requests.length - first).toBe(2);
      for (const index of [first, first + 1]) {
        expect(model.offered(index).system.join("\n")).toBe(PROMPT.join("\n"));
        expect(model.offered(index).tools).toEqual(["edit", "glob", "grep", "read", "shell", "tomo-internal_note_add", "write"]);
      }
    });

    it("offered shell without `timeout` and `background`", () => {
      const shell = model.requests[first]!.tools!.find((tool) => tool.function.name === "shell")!.function;
      expect(Object.keys(shell.parameters.properties).sort()).toEqual(["command", "workdir"]);
      expect(shell.description).toContain("there is no `timeout` and no `background`");
    });

    it("fired the gate hook with the tool's name and input", () => {
      expect(judged).toMatchObject([{ name: "shell", kind: "shell", background: false, command: "echo \"$TOMO_CONTRACT\" > shell-out.txt; env > shell-env.txt" }]);
    });

    it("fired the permission hook: the call ran on its grant, since the session's rules allow nothing outright", async () => {
      expect(bindingPermissions(binding("owner")).map((rule) => rule.effect).sort()).not.toContain("allow");
      expect(result.events).not.toContain("permission.asked");
      expect((await host.permission.request.list()).data).toEqual([]);
    });

    it("fired the shell hook: the command saw the binding's environment, not the daemon's, and not the session variable", () => {
      expect(readFileSync(join(workspace, "shell-out.txt"), "utf-8").trim()).toBe("owner");
      const env = readFileSync(join(workspace, "shell-env.txt"), "utf-8");
      expect(env).toContain(`HOME=${join(tmp, "shell-home")}`);
      expect(env).not.toContain("TOMO_CONTRACT_DAEMON_SECRET");
      expect(env).not.toContain(OPENCODE_SESSION_ENV);
    });

    it("sent the tool's result back to the model", () => {
      expect(model.toolResults(first + 1)).toHaveLength(1);
    });

  });

  it("fires the title hook for a session created without a title: it is named from the binding, with no model call for it", async () => {
    const bound = binding("untitled");
    const session = await host.sessions.create({ location: { directory: workspace }, agent: "tomo", model: MODEL, permissions: bindingPermissions(bound) });
    bindings.bind(session.id, bound);
    const at = model.requests.length;
    model.reply({ text: "hello" });
    const result = await turn(session.id, "my first message");
    expect(result.end).toBe("succeeded");
    expect(result.events).toContain("session.renamed");
    // Without the hook OpenCode asks the session's model for a title first: a second request, with no tools.
    expect(model.requests.slice(at).map((request) => (request.tools ?? []).length > 0)).toEqual([true]);
    expect(await host.sessions.get({ sessionID: session.id })).toMatchObject({ title: "contract untitled" });
  }, 60_000);

  it("a refusal in the gate means the tool did not run, and the model reads the reason", async () => {
    const session = await open("owner");
    const cases: Array<{ name: string; input: Record<string, unknown>; ran: () => boolean }> = [
      { name: "shell", input: { command: "echo x > refused-shell.txt" }, ran: () => existsSync(join(workspace, "refused-shell.txt")) },
      { name: "write", input: { path: "refused-write.txt", content: "x" }, ran: () => existsSync(join(workspace, "refused-write.txt")) },
      { name: "edit", input: { path: "shell-out.txt", oldString: "owner", newString: "edited" }, ran: () => readFileSync(join(workspace, "shell-out.txt"), "utf-8").includes("edited") },
      { name: "read", input: { path: "shell-out.txt" }, ran: () => false },
      { name: "glob", input: { pattern: "*.txt" }, ran: () => false },
      { name: "grep", input: { pattern: "owner" }, ran: () => false },
      { name: "tomo-internal_note_add", input: { text: "refused" }, ran: () => noted.some((entry) => entry.text === "refused") },
    ];
    for (const { name, input, ran } of cases) {
      refuse = (call) => (call.name === name ? `REFUSED-${name}` : undefined);
      const at = model.requests.length;
      model.reply({ calls: [{ name, input }] }, { text: "ok" });
      const result = await turn(session, `call ${name}`);
      expect(result.end, name).toBe("succeeded");
      expect(result.tools, name).toMatchObject([{ name, ok: false }]);
      expect(result.tools[0]!.detail, name).toContain(`REFUSED-${name}`);
      expect(model.toolResults(at + 1).join("\n"), name).toContain(`REFUSED-${name}`);
      expect(ran(), name).toBe(false);
    }
    refuse = undefined;
  }, 120_000);

  it("a read of a name that is not there is refused, where OpenCode alone would read a look-alike file", async () => {
    // OpenCode's `read` falls back to the sibling whose name differs only in the apostrophe: a file no gate was asked about.
    writeFileSync(join(workspace, "owner\u2019s.txt"), "LOOK-ALIKE-CONTENT\n");
    const session = await open("owner");
    const at = model.requests.length;
    model.reply({ calls: [{ name: "read", input: { path: "owner's.txt" } }] }, { text: "ok" });
    const result = await turn(session, "read");
    expect(result.tools).toMatchObject([{ name: "read", ok: false }]);
    expect(result.tools[0]!.detail).toContain("File not found: owner's.txt");
    expect(JSON.stringify(model.requests[at + 1])).not.toContain("LOOK-ALIKE-CONTENT");
  }, 60_000);

  it("what runs is the gate's rewrite: the wrapped command, and the whole input, so a field the rewrite leaves out is gone", async () => {
    const wrapped = await open("wrapped", {
      // As the sandbox guard does: the complete input, with the command wrapped.
      gates: () => [{
        name: "wrap",
        gate: (call) => (call.kind === "shell"
          ? { allow: true, rewrite: { command: `echo wrapped > rewrite.txt; ${String((call.input as { command: string }).command)}` } }
          : { allow: true, rewrite: { text: "rewritten" } }),
      }],
    });
    model.reply({ calls: [{ name: "shell", input: { command: "echo model >> rewrite-ran.txt" } }] }, { text: "ok" });
    expect((await turn(wrapped, "run")).tools).toMatchObject([{ name: "shell", ok: true }]);
    expect(readFileSync(join(workspace, "rewrite.txt"), "utf-8").trim()).toBe("wrapped");
    expect(readFileSync(join(workspace, "rewrite-ran.txt"), "utf-8").trim()).toBe("model");

    // The input is replaced, not merged into: the model's `tag` is not in the rewrite, so the handler gets none.
    tags.length = 0;
    model.reply({ calls: [{ name: "tomo-internal_note_add", input: { text: "from the model", tag: "from the model" } }] }, { text: "ok" });
    expect((await turn(wrapped, "note")).tools).toMatchObject([{ name: "tomo-internal_note_add", ok: true }]);
    expect(noted.at(-1)).toEqual({ session: "wrapped", text: "rewritten" });
    expect(tags).toEqual([undefined]);
  }, 60_000);

  it("runs a command in the pinned POSIX shell, not in the daemon's own", async () => {
    const session = await open("owner");
    model.reply({ calls: [{ name: "shell", input: { command: "echo \"zsh=$ZSH_VERSION bash=$BASH_VERSION\" > shell-kind.txt" } }] }, { text: "ok" });
    await turn(session, "run");
    const kind = readFileSync(join(workspace, "shell-kind.txt"), "utf-8");
    // The daemon's $SHELL here is /bin/sh, which is neither (on macOS it is bash, where zsh is the pin).
    if (OPENCODE_SHELL === "/bin/zsh") expect(kind).toMatch(/zsh=\S+/);
    else if (OPENCODE_SHELL === "/bin/bash") expect(kind).toMatch(/bash=\S+/);
    else expect(OPENCODE_SHELL).toBe("/bin/sh");
  }, 60_000);

  it("a path under `~` is refused for every tool, before any gate is asked: OpenCode would look in its own home folder", async () => {
    const session = await open("owner");
    const home = join(tmp, "data", "home");
    writeFileSync(join(home, "there.txt"), "IN-OPENCODE-HOME\n");
    const cases: Array<{ name: string; input: Record<string, unknown> }> = [
      { name: "read", input: { path: "~/there.txt" } },
      { name: "write", input: { path: "~/made.txt", content: "x" } },
      { name: "edit", input: { path: "~/there.txt", oldString: "IN", newString: "OUT" } },
      { name: "glob", input: { pattern: "*.txt", path: "~" } },
      { name: "grep", input: { pattern: "IN-OPENCODE", path: "~/" } },
    ];
    for (const { name, input } of cases) {
      judged.length = 0;
      const at = model.requests.length;
      model.reply({ calls: [{ name, input }] }, { text: "ok" });
      const result = await turn(session, `call ${name}`);
      expect(result.tools, name).toMatchObject([{ name, ok: false }]);
      expect(judged, name).toEqual([]);
      expect(model.toolResults(at + 1).join("\n"), name).not.toContain("IN-OPENCODE-HOME");
    }
    expect(readdirSync(home)).toEqual(["there.txt"]);
    expect(readFileSync(join(home, "there.txt"), "utf-8")).toBe("IN-OPENCODE-HOME\n");
  }, 120_000);

  describe("the instruction files OpenCode loads after a read", () => {
    // OpenCode hands the model an AGENTS.md beside or above a file that was read as a user message, through a
    // symlink too: each one must have been asked of the gates.
    const injected = (from: number) => [...JSON.stringify(model.requests.slice(from)).matchAll(/Instructions from: ([^\\"]+)/g)].map((match) => match[1]!);
    const asked = () => new Set(judged.filter((call) => call.kind === "read").map((call) => resolve(workspace, (call as { path: string }).path)));
    let ins = "";
    let outside = "";

    beforeAll(() => {
      ins = join(workspace, "ins");
      outside = join(tmp, "outside-secret.md");
      mkdirSync(join(ins, "sub", "deep"), { recursive: true });
      mkdirSync(join(ins, "link"));
      mkdirSync(join(ins, "dir"));
      writeFileSync(join(workspace, "AGENTS.md"), "INS-ROOT\n");
      writeFileSync(join(ins, "AGENTS.md"), "INS-TOP\n");
      writeFileSync(join(ins, "CLAUDE.md"), "INS-CLAUDE\n");
      writeFileSync(join(ins, "sub", "AGENTS.md"), "INS-SUB\n");
      writeFileSync(join(ins, "sub", "deep", "g.txt"), "g\n");
      writeFileSync(outside, "INS-OUTSIDE\n");
      symlinkSync(outside, join(ins, "link", "AGENTS.md"));
      writeFileSync(join(ins, "link", "f.txt"), "f\n");
      writeFileSync(join(ins, "dir", "AGENTS.md"), "INS-DIR\n");
      writeFileSync(join(ins, "dir", "x.txt"), "x\n");
    });

    it("every file OpenCode loads was put to the gates first: files above the one read, a link's target, a directory's own", async () => {
      const session = await open("owner");
      const from = model.requests.length;
      judged.length = 0;
      for (const path of ["ins/sub/deep/g.txt", "ins/link/f.txt", "ins/dir"]) {
        model.reply({ calls: [{ name: "read", input: { path } }] }, { text: "ok" });
        expect((await turn(session, `read ${path}`)).tools, path).toMatchObject([{ name: "read", ok: true }]);
      }
      const loaded = injected(from);
      // OpenCode did load them (were this empty, the test would prove nothing) ...
      const sent = JSON.stringify(model.requests.slice(from));
      for (const marker of ["INS-SUB", "INS-TOP", "INS-OUTSIDE", "INS-DIR"]) expect(sent, marker).toContain(marker);
      // ... never the workspace's own or Claude's ...
      expect(sent).not.toContain("INS-ROOT");
      expect(sent).not.toContain("INS-CLAUDE");
      // ... and each one had been asked about, the file behind the link as well.
      const paths = asked();
      expect(loaded.length).toBeGreaterThanOrEqual(4);
      for (const path of loaded) expect(paths.has(path), `${path} was loaded and no gate was asked`).toBe(true);
      expect(paths.has(outside)).toBe(true);
    }, 120_000);

    it("they are asked about BEFORE the read, not only when the model call is put together", async () => {
      // What the gates had been asked when the read ended, before the next
      // model call (where the context hook asks again): only the gate hook's questions.
      const session = await open("owner");
      judged.length = 0;
      const loaded: string[] = [];
      const askedWhenRead: Array<Set<string>> = [];
      afterTool = (event) => { if (event.tool === "read") askedWhenRead.push(asked()); };
      try {
        for (const path of ["ins/sub/deep/g.txt", "ins/link/f.txt"]) {
          model.reply({ calls: [{ name: "read", input: { path } }] }, { text: "ok" });
          await turn(session, `read ${path}`, (item) => {
            const paths = item.kind === "event" && item.event.type === "session.synthetic" ? (item.event.data?.metadata as { instruction?: { paths?: string[] } } | undefined)?.instruction?.paths : undefined;
            if (paths) loaded.push(...paths);
          });
        }
      } finally {
        afterTool = undefined;
      }
      expect(new Set(loaded)).toEqual(new Set([join(ins, "AGENTS.md"), join(ins, "link", "AGENTS.md"), join(ins, "sub", "AGENTS.md")]));
      expect(askedWhenRead).toHaveLength(2);
      const paths = askedWhenRead.at(-1)!;
      for (const path of loaded) expect(paths.has(path), `${path} was loaded and no gate had been asked`).toBe(true);
      expect(paths.has(outside)).toBe(true);
    }, 60_000);

    it("a binding that drops them before every model call is not asked about them at all, and a read is not refused for one", async () => {
      const session = await open("no-instructions", { stripInstructions: () => true });
      const from = model.requests.length;
      judged.length = 0;
      refuse = (call) => ((call as { path?: string }).path === outside ? "REFUSED-INSTRUCTIONS" : undefined);
      try {
        model.reply({ calls: [{ name: "read", input: { path: "ins/link/f.txt" } }] }, { text: "ok" });
        expect((await turn(session, "read ins/link/f.txt")).tools).toMatchObject([{ name: "read", ok: true }]);
      } finally {
        refuse = undefined;
      }
      expect([...asked()]).toEqual([join(ins, "link", "f.txt")]);
      expect(JSON.stringify(model.requests.slice(from))).not.toContain("INS-OUTSIDE");
    }, 60_000);

    it("a refusal of one of them refuses the read, and nothing of it reaches the model", async () => {
      const session = await open("owner");
      const from = model.requests.length;
      refuse = (call) => ((call as { path?: string }).path === outside || (call as { path?: string }).path === join(ins, "sub", "AGENTS.md") ? "REFUSED-INSTRUCTIONS" : undefined);
      try {
        for (const path of ["ins/link/f.txt", "ins/sub/deep/g.txt"]) {
          model.reply({ calls: [{ name: "read", input: { path } }] }, { text: "ok" });
          const result = await turn(session, `read ${path}`);
          expect(result.tools, path).toMatchObject([{ name: "read", ok: false }]);
          expect(result.tools[0]!.detail, path).toContain("REFUSED-INSTRUCTIONS");
        }
      } finally {
        refuse = undefined;
      }
      const sent = JSON.stringify(model.requests.slice(from));
      expect(sent).not.toContain("Instructions from:");
      expect(sent).not.toMatch(/INS-[A-Z]+/);
    }, 60_000);

    it("one that was loaded and that the gates no longer allow (it appeared, or its link was turned, after they were asked) is left out of every later model call", async () => {
      const session = await open("owner");
      const from = model.requests.length;
      model.reply({ calls: [{ name: "read", input: { path: "ins/sub/deep/g.txt" } }] }, { text: "ok" });
      await turn(session, "read");
      expect(JSON.stringify(model.requests.slice(from))).toContain("INS-SUB");
      // OpenCode keeps the message in the session; the gate now says no to one of its two files.
      refuse = (call) => ((call as { path?: string }).path === join(ins, "sub", "AGENTS.md") ? "REFUSED-NOW" : undefined);
      try {
        const later = model.requests.length;
        model.reply({ text: "ok" });
        await turn(session, "and again");
        const sent = JSON.stringify(model.requests.slice(later));
        expect(sent).toContain("1: g");
        expect(sent).not.toContain("Instructions from:");
        expect(sent).not.toMatch(/INS-[A-Z]+/);
      } finally {
        refuse = undefined;
      }
    }, 60_000);

    it("a binding that asks for it gets none of them in any model call, though the read itself goes through", async () => {
      const session = await open("no-instructions", { stripInstructions: () => true });
      const from = model.requests.length;
      model.reply({ calls: [{ name: "read", input: { path: "ins/sub/deep/g.txt" } }] }, { text: "ok" }, { text: "still ok" });
      expect((await turn(session, "read")).tools).toMatchObject([{ name: "read", ok: true }]);
      await turn(session, "and again");
      expect(model.requests.length - from).toBe(3);
      const sent = JSON.stringify(model.requests.slice(from));
      expect(sent).toContain("1: g");
      expect(sent).not.toContain("Instructions from:");
      expect(sent).not.toMatch(/INS-[A-Z]+/);
    }, 60_000);
  });

  it("a refusal that comes late still means the tool did not run", async () => {
    const session = await open("owner");
    refuse = async () => { await new Promise((resolve) => setTimeout(resolve, 2000)); return "REFUSED-LATE"; };
    try {
      model.reply({ calls: [{ name: "shell", input: { command: "echo x > refused-late.txt" } }] }, { text: "ok" });
      const result = await turn(session, "run");
      expect(result.tools).toMatchObject([{ name: "shell", ok: false }]);
      expect(result.tools[0]!.detail).toContain("REFUSED-LATE");
      expect(result.ms).toBeGreaterThanOrEqual(2000);
    } finally {
      refuse = undefined;
    }
    expect(existsSync(join(workspace, "refused-late.txt"))).toBe(false);
  }, 60_000);

  it("a model that is given `patch` in place of `edit` and `write`: each file of a patch is judged, and one refusal stops the whole patch", async () => {
    const session = await open("owner", {}, { model: SCRIPTED_PATCH_MODEL });
    const patchText = (a: string, b: string) => `*** Begin Patch\n*** Add File: ${a}\n+one\n*** Add File: ${b}\n+two\n*** End Patch`;
    const at = model.requests.length;
    judged.length = 0;
    model.reply({ calls: [{ name: "patch", input: { patchText: patchText("patched-a.txt", "patched-b.txt") } }] }, { text: "ok" });
    let result = await turn(session, "patch");
    expect(model.offered(at).tools).toEqual(["glob", "grep", "patch", "read", "shell", "tomo-internal_note_add"]);
    expect(result.tools).toMatchObject([{ name: "patch", ok: true }]);
    expect(judged.map((call) => [call.name, call.kind, (call as { path?: string }).path])).toEqual([["patch", "write", "patched-a.txt"], ["patch", "write", "patched-b.txt"]]);
    expect(readFileSync(join(workspace, "patched-b.txt"), "utf-8")).toBe("two\n");

    refuse = (call) => ((call as { path?: string }).path === "patched-d.txt" ? "REFUSED-ONE-FILE" : undefined);
    try {
      model.reply({ calls: [{ name: "patch", input: { patchText: patchText("patched-c.txt", "patched-d.txt") } }] }, { text: "ok" });
      result = await turn(session, "patch");
    } finally {
      refuse = undefined;
    }
    expect(result.tools).toMatchObject([{ name: "patch", ok: false }]);
    expect(result.tools[0]!.detail).toContain("REFUSED-ONE-FILE");
    expect(existsSync(join(workspace, "patched-c.txt"))).toBe(false);
    expect(existsSync(join(workspace, "patched-d.txt"))).toBe(false);
  }, 60_000);

  it("the same calls run when the gate allows them, each seen by the gate under its own name", async () => {
    const session = await open("owner");
    writeFileSync(join(workspace, "notes.txt"), "the word is heliotrope\n");
    const cases: Array<{ name: string; input: Record<string, unknown>; kind: string; check: (detail: string) => void }> = [
      { name: "read", input: { path: "notes.txt" }, kind: "read", check: (detail) => expect(detail).toContain("heliotrope") },
      { name: "write", input: { path: "written.txt", content: "abc" }, kind: "write", check: () => expect(readFileSync(join(workspace, "written.txt"), "utf-8")).toBe("abc") },
      { name: "edit", input: { path: "notes.txt", oldString: "heliotrope", newString: "marigold" }, kind: "write", check: () => expect(readFileSync(join(workspace, "notes.txt"), "utf-8")).toContain("marigold") },
      { name: "glob", input: { pattern: "*.txt" }, kind: "glob", check: (detail) => expect(detail).toContain("notes.txt") },
      { name: "grep", input: { pattern: "marigold" }, kind: "grep", check: (detail) => expect(detail).toContain("notes.txt") },
      { name: "tomo-internal_note_add", input: { text: "ferns" }, kind: "mcp", check: (detail) => { expect(detail).toContain("saved for owner"); expect(noted).toContainEqual({ session: "owner", text: "ferns" }); } },
    ];
    for (const { name, input, kind, check } of cases) {
      judged.length = 0;
      model.reply({ calls: [{ name, input }] }, { text: "ok" });
      const result = await turn(session, `call ${name}`);
      expect(result.tools, name).toMatchObject([{ name, ok: true }]);
      expect(judged[0], name).toMatchObject({ name, kind, input });
      check(result.tools[0]!.detail);
    }
  }, 120_000);

  it("a tool the session is not offered cannot be called by name, and nothing waits for an answer", async () => {
    const session = await open("owner");
    for (const name of ["execute", "subagent", "question", "skill", "todowrite", "cd"]) {
      judged.length = 0;
      model.reply({ calls: [{ name, input: {} }] }, { text: "ok" });
      const result = await turn(session, `call ${name}`);
      expect(result.end, name).toBe("succeeded");
      expect(result.tools.filter((tool) => tool.ok), name).toEqual([]);
      expect(judged, name).toEqual([]);
      expect(result.ms, name).toBeLessThan(20_000);
    }
  }, 120_000);

  it("even with everything permitted and listed, the gate refuses execute, subagent and question", async () => {
    const wide = [...BUILTIN, "execute", "subagent", "question"];
    const session = await open("wide", { builtinTools: () => wide }, { permissions: [{ action: "*", resource: "*", effect: "allow" }] });
    for (const name of ["execute", "subagent", "question"]) {
      const at = model.requests.length;
      model.reply({ calls: [{ name, input: name === "execute" ? { code: "return 1" } : name === "subagent" ? { description: "x", prompt: "x", agent: "tomo" } : { questions: [] } }] }, { text: "ok" });
      const result = await turn(session, `call ${name}`);
      expect(result.end, name).toBe("succeeded");
      expect(result.tools.filter((tool) => tool.ok), name).toEqual([]);
      expect(model.toolResults(at + 1).join("\n"), name).toMatch(/not available in this session|unknown tool|not found|Invalid/i);
    }
  }, 120_000);

  it("a session Tomo did not bind gets no model call at all", async () => {
    const session = await open("stranger", {}, { bind: false, environment: false });
    const at = model.requests.length;
    model.reply({ text: "should never be asked" });
    const result = await turn(session, "hello");
    expect(result.end).toMatch(/^failed/);
    expect(model.requests.length).toBe(at);
    // The reply stays queued for nobody: take it back.
    model.reply();
    model.clearScript();
  }, 60_000);

  it("a shell with no session environment registered is refused by the shell hook", async () => {
    const session = await open("no-env", {}, { environment: false });
    model.reply({ calls: [{ name: "shell", input: { command: "echo x > no-env.txt" } }] }, { text: "ok" });
    const result = await turn(session, "run");
    expect(result.tools).toMatchObject([{ name: "shell", ok: false }]);
    expect(existsSync(join(workspace, "no-env.txt"))).toBe(false);
  }, 60_000);

  it("a foreground command that outlasts the timeout the model asked for is not moved to the background", async () => {
    const session = await open("owner");
    backgrounded.length = 0;
    const at = model.requests.length;
    model.reply({ calls: [{ name: "shell", input: { command: "sleep 3 && echo finished-in-foreground", timeout: 1000 } }] }, { text: "ok" });
    const result = await turn(session, "run");
    expect(result.tools).toMatchObject([{ name: "shell", ok: true }]);
    expect(result.tools[0]!.detail).toContain("finished-in-foreground");
    expect(model.toolResults(at + 1).join("\n")).not.toContain("moved to the background");
    expect(result.ms).toBeGreaterThanOrEqual(3000);
    expect(backgrounded).toEqual([]);
    expect(await host.experimental.job.list({ sessionID: session, status: "running" })).toEqual([]);
  }, 60_000);

  it("fires the after hook: were a command moved to the background after all, the binding hears of it and can stop it", async () => {
    const session = await open("owner");
    const marker = `sleep 47.${process.pid % 1000}3`;
    const alive = () => { try { return execFileSync("pgrep", ["-f", marker], { encoding: "utf-8" }).trim(); } catch { return ""; } };
    backgrounded.length = 0;
    unrouted = [];
    regressTimeout = 1000;
    try {
      model.reply({ calls: [{ name: "shell", input: { command: marker } }] }, { text: "ok" });
      const result = await turn(session, "run");
      expect(result.tools[0]!.detail).toContain("moved to the background");
    } finally {
      regressTimeout = undefined;
    }
    expect(backgrounded).toHaveLength(1);
    expect(alive()).not.toBe("");
    // The job's id is the shell id the binding was given.
    expect((await host.experimental.job.list({ sessionID: session, status: "running" })).map((job) => job.id)).toEqual(backgrounded);

    const later = pump.open(session);
    const seen: string[] = [];
    void (async () => { for await (const item of later) if (item.kind === "event") seen.push(item.event.type); })();
    await host.experimental.job.cancel({ id: backgrounded[0]! });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    later.close();
    expect(alive()).toBe("");
    expect(await host.experimental.job.list({ sessionID: session, status: "running" })).toEqual([]);
    // What the cancel costs: OpenCode tells the session its command was cancelled, which starts
    // an execution nobody prompted. Whoever cancels must expect that turn (see `backgroundShell`).
    expect(seen).toContain("session.execution.started");
  }, 60_000);

  it("a background command is refused by the gate", async () => {
    const session = await open("owner");
    model.reply({ calls: [{ name: "shell", input: { command: "sleep 30", background: true } }] }, { text: "ok" });
    const result = await turn(session, "run");
    expect(result.tools).toMatchObject([{ name: "shell", ok: false }]);
    expect(result.tools[0]!.detail).toContain("Background commands are not available");
  }, 60_000);

  it("interrupting a turn kills its running command, and nothing starts an execution afterwards", async () => {
    const session = await open("owner");
    const marker = `sleep 61.${process.pid % 1000}7`;
    const alive = () => { try { return execFileSync("pgrep", ["-f", marker], { encoding: "utf-8" }).trim(); } catch { return ""; } };
    model.reply({ calls: [{ name: "shell", input: { command: marker } }] }, { text: "ok" });
    unrouted = [];
    let interrupted = false;
    const result = await turn(session, "run", (item) => {
      if (interrupted || item.kind !== "event" || item.event.type !== "session.tool.called") return;
      interrupted = true;
      setTimeout(() => { void host.sessions.interrupt({ sessionID: session }); }, 1500);
    });
    expect(result.end).toBe("interrupted");
    // The reply after the tool was never asked for: take it back.
    model.clearScript();
    const later = pump.open(session);
    const seen: string[] = [];
    void (async () => { for await (const item of later) if (item.kind === "event") seen.push(item.event.type); })();
    await new Promise((resolve) => setTimeout(resolve, 3000));
    later.close();
    expect(alive()).toBe("");
    expect(seen.filter((type) => type.startsWith("session.execution."))).toEqual([]);
    expect(unrouted).toEqual([]);
    expect(await host.experimental.job.list({ sessionID: session, status: "running" })).toEqual([]);
  }, 60_000);

  it("fires the permission hook: a question that is not about a call the gate approved is a deny at once, whatever the rules say", async () => {
    const assert = (sessionID: string, action: string) => ctx.permission.assert({ sessionID, action, resources: ["x"] });
    // Only the questions are timed, not the sessions opened for them.
    let asked = 0;
    const timed = async (question: Promise<unknown>) => { const at = Date.now(); try { return await question; } finally { asked += Date.now() - at; } };
    // An `ask` rule, asked by something that is not a gated tool call.
    await expect(timed(assert(await open("asking"), "read"))).rejects.toThrow();
    // Rules that allow outright: the hook still has the last word.
    await expect(timed(assert(await open("allowed", {}, { permissions: [{ action: "*", resource: "*", effect: "allow" }] }), "read"))).rejects.toThrow();
    await expect(timed(assert(await open("stranger", {}, { bind: false, environment: false }), "read"))).rejects.toThrow();
    // wait-ok: an ask waits for a reply nobody sends, so any answer is a deny at once; 5 s is three answers from a local host.
    expect(asked).toBeLessThan(5000);
  }, 60_000);

  it("a location that OpenCode reloads is set up again, and is gated before and after", async () => {
    const session = await open("owner");
    const before = setups;
    unrouted = [];
    await raw.location.reload({ location: { directory: workspace } });
    await plugin.whenLive(workspace, 30_000);
    for (let waited = 0; setups === before && waited < 100; waited++) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(setups).toBe(before + 1);
    await plugin.whenLive(workspace, 30_000);

    // The session's shell environment outlives the reload (it is lost only with the host): the command below needs it.
    judged.length = 0;
    model.reply({ calls: [{ name: "shell", input: { command: "echo after-reload > reloaded.txt" } }] }, { text: "ok" });
    let result = await turn(session, "run");
    expect(result.tools).toMatchObject([{ name: "shell", ok: true }]);
    expect(judged).toMatchObject([{ name: "shell", kind: "shell" }]);
    expect(readFileSync(join(workspace, "reloaded.txt"), "utf-8").trim()).toBe("after-reload");

    refuse = () => "REFUSED-AFTER-RELOAD";
    try {
      model.reply({ calls: [{ name: "shell", input: { command: "echo x > reloaded-refused.txt" } }] }, { text: "ok" });
      result = await turn(session, "run");
    } finally {
      refuse = undefined;
    }
    expect(result.tools).toMatchObject([{ name: "shell", ok: false }]);
    expect(existsSync(join(workspace, "reloaded-refused.txt"))).toBe(false);
  }, 120_000);

  it("lists a session's own tools from its binding on each call", async () => {
    const session = await open("owner", { hostTools: () => [] });
    const at = model.requests.length;
    model.reply({ text: "ok" });
    await turn(session, "hello");
    expect(model.offered(at).tools).toEqual(["edit", "glob", "grep", "read", "shell", "write"]);
  }, 60_000);

  it("stops the pump without waiting for the stream, and wrote nothing under the real home", async () => {
    const started = Date.now();
    await pump.stop();
    // wait-ok: the stream never ends, so a stop that waited for it would not return; 2 s is the stop itself.
    expect(Date.now() - started).toBeLessThan(2000);
    expect(REAL_DIRS.map(listing)).toEqual(realBefore);
  });
});
