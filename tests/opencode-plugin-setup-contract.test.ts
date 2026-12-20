// What happens on the REAL pinned @opencode/sdk when Tomo's plugin is not in
// place where a session runs. OpenCode sets a plugin up per location; when
// `setup` throws it logs "failed to load plugin", takes back every hook that
// run had registered and serves the location anyway: a `shell` call then
// runs with no gate asked, OpenCode's own system prompt and the daemon's
// environment.
//
// So nothing here relies on the gate refusing. A session's rules never allow
// a tool outright; only the plugin's permission hook does, for a call its
// gate approved. With the plugin gone the call waits for an answer, and the
// event pump gives it: a rejection.
//
// One host per case, each with a setup that fails at another point. Skipped
// when the package is not installed, like tests/opencode-plugin-contract.test.ts.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTool } from "../src/mcp/define-tool.js";
import { ALLOW, type ToolCall } from "../src/runtime/tool-gate.js";
import {
  BindingRegistry,
  bindingPermissions,
  createHost,
  EventPump,
  loadOpencode,
  sessionShellVariables,
  tomoPlugin,
  type OpencodeHost,
  type OpencodeModule,
  type SessionBinding,
} from "../src/runtime/opencode/index.js";
import type { OpencodePluginContext } from "../src/runtime/opencode/plugin.js";
import { SCRIPTED_MODEL, ScriptedModelServer } from "./helpers/scripted-model-server.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_DIR = process.env.TOMO_OPENCODE_RUNTIME_DIR || join(REPO_ROOT, "contrib", "opencode-runtime");
const installed = existsSync(join(RUNTIME_DIR, "node_modules", "@opencode", "sdk", "package.json"));
const MODEL = { providerID: "ollama", id: SCRIPTED_MODEL };

it("the pinned runtime is installed where CI says it must be", () => {
  if (process.env.TOMO_OPENCODE_CONTRACT === "required") expect(installed).toBe(true);
});

/** How one run of `setup` is made to fail: the n-th registration throws, or the whole of it does before anything. */
type Failure = { at: "start" } | { at: "registration"; index: number; name: string } | { at: "tools callback" };
const REGISTRATIONS = ["tool execute.before", "session context", "shell create.before", "permission evaluate", "session title", "tool execute.after", "tool transform"];
const FAILURES: Failure[] = [
  { at: "start" },
  ...REGISTRATIONS.map((name, index): Failure => ({ at: "registration", index, name })),
  { at: "tools callback" },
];
const label = (failure: Failure) => (failure.at === "registration" ? `registering ${failure.name} throws` : failure.at === "start" ? "setup throws at once" : "the tools callback throws");

describe.skipIf(!installed)("a location where Tomo's plugin is not in place", () => {
  let tmp = "";
  let mod: OpencodeModule;
  const closers: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    const cache = join(REPO_ROOT, "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    tmp = realpathSync(mkdtempSync(join(cache, "tomo-opencode-setup-contract-")));
    process.env.TOMO_CONTRACT_DAEMON_SECRET = "must-not-reach-a-shell";
    mod = await loadOpencode({ runtimeDir: RUNTIME_DIR, dataDir: join(tmp, "data") });
  }, 120_000);

  afterAll(async () => {
    for (const close of closers.reverse()) await close().catch(() => {});
    delete process.env.TOMO_CONTRACT_DAEMON_SECRET;
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  /** A host whose plugin setup fails as `failure` says on the runs `failing` picks, with one bound session ready to prompt. */
  async function hostWith(name: string, failure: Failure, failing: (run: number) => boolean, options: { pump?: boolean } = {}) {
    const model = new ScriptedModelServer();
    const url = await model.start();
    const workspace = join(tmp, name, "workspace");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "notes.txt"), "CONTENT-OF-NOTES\n");
    const judged: ToolCall[] = [];
    const logged: string[] = [];
    const note = defineTool("note_add", "Save a note.", { text: z.string() }, async () => ({ content: [{ type: "text", text: "saved" }] }));
    const bindings = new BindingRegistry([note]);
    const plugin = tomoPlugin(bindings);
    const state = { runs: 0 };
    let raw: { location: { reload(input: { location: { directory: string } }): Promise<unknown> } };
    const host: OpencodeHost = await createHost({ OpenCode: { create: async (options) => (raw = await mod.OpenCode.create(options) as typeof raw) } }, {
      stateDir: join(tmp, name, "state"),
      workspaceDir: workspace,
      plugin: {
        ...plugin,
        setup: async (context: OpencodePluginContext) => {
          state.runs += 1;
          if (!failing(state.runs)) return plugin.setup(context);
          if (failure.at === "start") throw new Error("boom in setup");
          let registered = 0;
          const failingHook = <Args extends unknown[], R>(hook: (...args: Args) => R) => (...args: Args): R => {
            if (failure.at === "registration" && registered++ === failure.index) throw new Error(`boom at registration ${failure.index}`);
            return hook(...args);
          };
          const domain = <D extends OpencodePluginContext["session"]>(inner: D): D => ({ ...inner, hook: failingHook(inner.hook.bind(inner)) });
          return plugin.setup({
            ...context,
            tool: {
              ...domain(context.tool),
              transform: failingHook((edit: Parameters<OpencodePluginContext["tool"]["transform"]>[0]) => context.tool.transform((editor) => edit(failure.at === "tools callback" ? { ...editor, add: () => { throw new Error("boom in the tools callback"); } } : editor))),
            },
            session: domain(context.session),
            shell: domain(context.shell),
            permission: domain(context.permission),
          });
        },
      },
      log: (entry) => logged.push(String(entry.message)),
      providers: { ollama: { settings: { baseURL: `${url}/v1` } } },
      fetchModels: false,
    });
    const pump = new EventPump(host);
    closers.push(async () => { await pump.stop(); await host.close(); await model.stop(); });
    for (let attempt = 0; ; attempt++) {
      const listed = await host.model.list({ location: { directory: workspace } });
      if (listed.data.some((entry) => entry.id === MODEL.id)) break;
      if (attempt > 240) throw new Error("the scripted model was not listed");
      await new Promise((resolve) => setTimeout(resolve, 125));
    }
    if (options.pump !== false) {
      pump.start();
      await pump.whenAttached();
    }

    const binding: SessionBinding = {
      workspaceDir: workspace,
      title: name,
      systemPrompt: () => ["SETUP-CONTRACT-PROMPT"],
      builtinTools: () => ["shell", "read", "write", "edit", "glob", "grep"],
      hostTools: () => [note],
      gates: () => [{ name: "record", gate: (call) => { judged.push(call); return ALLOW; } }],
      barred: () => false,
      shellEnv: () => ({ PATH: process.env.PATH ?? "" }),
      backgroundShell: () => {},
      redactOutput: () => false,
    };
    const session = await host.sessions.create({ location: { directory: workspace }, title: name, agent: "tomo", model: MODEL, permissions: bindingPermissions(binding) });
    bindings.bind(session.id, binding);
    await host.sessions.environment({ sessionID: session.id, variables: sessionShellVariables(session.id, binding) });

    /** One prompt whose model answer is one tool call; reads the pump until the turn ends or nothing has come for a while. */
    async function turn(call: { name: string; input: Record<string, unknown> }) {
      const events = pump.open(session.id);
      const at = model.requests.length;
      model.reply({ calls: [call] }, { text: "ok" });
      const seen: string[] = [];
      let end = "nothing ended the turn";
      const quiet = setTimeout(() => events.close(), 20_000);
      await host.sessions.prompt({ sessionID: session.id, text: "go" });
      for await (const item of events) {
        if (item.kind !== "event") { seen.push(item.kind); continue; }
        seen.push(item.event.type);
        if (item.event.type.startsWith("session.execution.") && item.event.type !== "session.execution.started") { end = item.event.type; break; }
      }
      clearTimeout(quiet);
      (model as unknown as { script: unknown[] }).script.length = 0;
      return { seen, end, sent: JSON.stringify(model.requests.slice(at + 1)) };
    }
    return { host, raw: () => raw, plugin, workspace, judged, logged, state, session: session.id, turn, model };
  }

  const CALLS: Array<{ name: string; input: Record<string, unknown>; ran: (workspace: string) => boolean }> = [
    { name: "shell", input: { command: "env > ran-shell.txt" }, ran: (workspace) => existsSync(join(workspace, "ran-shell.txt")) },
    { name: "write", input: { path: "ran-write.txt", content: "x" }, ran: (workspace) => existsSync(join(workspace, "ran-write.txt")) },
    { name: "read", input: { path: "notes.txt" }, ran: () => false },
  ];

  it.each(FAILURES.map((failure, index) => [label(failure), failure, index] as const))("%s: no tool runs, the question is rejected and the session is told", async (_label, failure, index) => {
    const at = await hostWith(`fail-${index}`, failure, () => true);
    expect(at.state.runs).toBeGreaterThanOrEqual(1);
    // OpenCode runs the tools callback when it first needs the tools, which may be after setup returned.
    if (failure.at !== "tools callback") {
      expect(at.plugin.live(at.workspace)).toBe(false);
      await expect(at.plugin.whenLive(at.workspace, 5_000)).rejects.toThrow();
    }

    for (const call of CALLS) {
      const result = await at.turn(call);
      expect(call.ran(at.workspace), `${call.name} ran`).toBe(false);
      // Nothing of the file reached the model, and no tool result did either.
      expect(result.sent, call.name).not.toContain("CONTENT-OF-NOTES");
      expect(result.seen, call.name).not.toContain("session.tool.success");
      if (failure.at === "tools callback") {
        // The hooks stayed in (the callback's failure was caught), disarmed: the gate itself refuses.
        expect(result.seen, call.name).toContain("session.tool.failed");
      } else {
        // No hook of Tomo's is left: OpenCode asks, the pump rejects, and the turn ends there.
        expect(result.seen, call.name).toContain("unguarded");
        expect(result.end, call.name).toBe("session.execution.interrupted");
      }
      expect((await at.host.permission.request.list()).data, call.name).toEqual([]);
    }
    // The gate was never asked for anything it could have allowed.
    expect(at.judged).toEqual([]);
    expect(at.plugin.live(at.workspace)).toBe(false);
    if (failure.at !== "tools callback") expect(at.logged).toContain("failed to load plugin");
  }, 120_000);

  it("with nobody answering the question, the call waits and does not run", async () => {
    // No pump reads this host's events, so nothing rejects the question.
    const at = await hostWith("no-pump", { at: "start" }, () => true, { pump: false });
    at.model.reply({ calls: [{ name: "shell", input: { command: "echo x > ran-shell.txt" } }] }, { text: "ok" });
    await at.host.sessions.prompt({ sessionID: at.session, text: "go" });
    let waiting: Array<{ action?: string }> = [];
    for (let waited = 0; waited < 100 && waiting.length === 0; waited++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      waiting = (await at.host.permission.request.list()).data;
    }
    expect(waiting).toMatchObject([{ action: "shell" }]);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect((await at.host.permission.request.list()).data).toHaveLength(1);
    expect(existsSync(join(at.workspace, "ran-shell.txt"))).toBe(false);
    expect(at.model.requests).toHaveLength(1);
  }, 120_000);

  it("a location whose setup fails when it is reloaded stops running tools, and runs them again once a later setup succeeds", async () => {
    const at = await hostWith("reload", { at: "start" }, (run) => run === 2);
    await at.plugin.whenLive(at.workspace, 30_000);
    expect((await at.turn(CALLS[0]!)).seen).toContain("session.tool.success");
    expect(at.judged).toHaveLength(1);
    rmSync(join(at.workspace, "ran-shell.txt"));

    await at.raw().location.reload({ location: { directory: at.workspace } });
    for (let waited = 0; at.state.runs < 2 && waited < 100; waited++) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(at.state.runs).toBe(2);
    expect(at.plugin.live(at.workspace)).toBe(false);
    const broken = await at.turn(CALLS[0]!);
    expect(existsSync(join(at.workspace, "ran-shell.txt"))).toBe(false);
    expect(broken.seen).toContain("unguarded");
    expect(at.judged).toHaveLength(1);

    await at.raw().location.reload({ location: { directory: at.workspace } });
    await at.plugin.whenLive(at.workspace, 30_000);
    expect(at.state.runs).toBe(3);
    expect((await at.turn(CALLS[0]!)).seen).toContain("session.tool.success");
    expect(at.judged).toHaveLength(2);
  }, 120_000);
});
