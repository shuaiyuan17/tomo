// Tomo's OpenCode plugin against a recording plugin context
// (tests/helpers/fake-opencode-host.ts). The gate first: one test per way it
// refuses, each built so that taking that branch out of plugin.ts lets the
// call through and the test fails.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineTool } from "../src/mcp/define-tool.js";
import { ALLOW, deny, type NamedGate, type ToolCall } from "../src/runtime/tool-gate.js";
import {
  BindingRegistry,
  bindingPermissions,
  GATE_FAILED,
  HOST_NAMESPACE,
  instructionFiles,
  OPENCODE_SESSION_ENV,
  OPENCODE_SHELL,
  sessionShellVariables,
  tomoPlugin,
  toolJsonSchema,
  type SessionBinding,
  type TomoPlugin,
} from "../src/runtime/opencode/plugin.js";
import { FAKE_LOCATION, runPluginSetup, type PluginHarness } from "./helpers/fake-opencode-host.js";
import { cutShort, WHOLE_PICTURES } from "./helpers/small-pictures.js";

const SESSION = "ses_owner";
// A real folder: the gate looks on disk for the file a `read` names.
const WORKSPACE = realpathSync(mkdtempSync(join(tmpdir(), "tomo-opencode-plugin-")));
writeFileSync(join(WORKSPACE, "a.txt"), "a\n");
mkdirSync(join(WORKSPACE, "folder"));
afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true }));
const BUILTIN = ["shell", "read", "write", "edit", "patch", "glob", "grep"];

const handled: Array<{ session: string; args: unknown }> = [];
const todoAdd = (session: string) => defineTool("todo_add", `Add a todo (${session}).`, { title: z.string(), ref: z.string().optional(), priority: z.number().default(3) }, async (args) => {
  handled.push({ session, args });
  return { content: [{ type: "text", text: `added ${args.title}` }] };
});
const ownerOnly = defineTool("memory_read", "Read a memory file.", { path: z.string() }, async () => ({ content: [{ type: "text", text: "memory" }] }));

interface TestBinding extends SessionBinding {
  judged: ToolCall[];
  backgrounded: string[];
  set: Partial<Pick<SessionBinding, "systemPrompt" | "builtinTools" | "hostTools" | "gates" | "barred" | "shellEnv">>;
}

function makeBinding(session = "owner"): TestBinding {
  const binding: TestBinding = {
    judged: [],
    backgrounded: [],
    set: {},
    workspaceDir: WORKSPACE,
    title: `title of ${session}`,
    systemPrompt: () => binding.set.systemPrompt?.() ?? [`You are Tomo for ${session}.`, "Second part."],
    builtinTools: () => binding.set.builtinTools?.() ?? BUILTIN,
    hostTools: () => binding.set.hostTools?.() ?? [todoAdd(session), ownerOnly],
    gates: () => binding.set.gates?.() ?? [{ name: "recorder", gate: (call) => { binding.judged.push(call); return ALLOW; } }],
    barred: () => binding.set.barred?.() ?? false,
    shellEnv: () => binding.set.shellEnv?.() ?? { PATH: "/usr/bin", TOMO_SESSION_KEY: `dm:${session}` },
    backgroundShell: (id) => { binding.backgrounded.push(id); },
    redactOutput: () => false,
  };
  return binding;
}

let bindings: BindingRegistry;
let binding: TestBinding;
let harness: PluginHarness;
let plugin: TomoPlugin;

beforeEach(async () => {
  handled.length = 0;
  bindings = new BindingRegistry([todoAdd("catalog"), ownerOnly]);
  binding = makeBinding();
  bindings.bind(SESSION, binding);
  plugin = tomoPlugin(bindings);
  harness = await runPluginSetup(plugin);
});

/** A `tool.execute.before` event as OpenCode sends it. */
const call = (tool: string, input: unknown, over: Record<string, unknown> = {}) => ({ tool, input, codemode: false, sessionID: SESSION, agent: "tomo", messageID: "msg_1", id: "call_1", ...over });
const gate = (event: Record<string, unknown>) => harness.fire("tool execute.before", event);
const gates = (...list: NamedGate[]) => { binding.set.gates = () => list; };

/** A tool as the context hook hands it to the model: its JSON schema under `input`. */
type ModelTool = { description: string; input: { required?: string[]; properties: Record<string, unknown> } };

describe("setup", () => {
  it("puts the gate in place before anything else, and registers exactly the hooks it documents", () => {
    expect(harness.order).toEqual([
      "tool execute.before", "session context", "session compaction", "session generate", "shell create.before", "permission evaluate", "session title", "tool execute.after", "tool transform",
    ]);
  });

  it("registers the catalog under one namespace, every tool outside Code Mode", () => {
    expect(harness.namespaces.map((namespace) => namespace.name)).toEqual([HOST_NAMESPACE]);
    expect([...harness.tools.keys()]).toEqual(["tomo-internal_todo_add", "tomo-internal_memory_read"]);
    for (const tool of harness.tools.values()) expect(tool.options).toEqual({ namespace: HOST_NAMESPACE, codemode: false });
    // The input side of the schema: an argument with a default is not required.
    expect(harness.tools.get("tomo-internal_todo_add")!.input).toMatchObject({ type: "object", required: ["title"], properties: { title: { type: "string" }, priority: { type: "number" } } });
  });

  it("is live for a location once its setup ran to the end, and for no other", async () => {
    const fresh = tomoPlugin(bindings);
    expect(fresh.live(FAKE_LOCATION)).toBe(false);
    const waiting = fresh.whenLive(FAKE_LOCATION);
    await runPluginSetup(fresh);
    await expect(waiting).resolves.toBeUndefined();
    expect(fresh.live(FAKE_LOCATION)).toBe(true);
    expect(fresh.live("/another/place")).toBe(false);
    await expect(fresh.whenLive("/another/place", 20)).rejects.toThrow("was not set up for /another/place within 20 ms");
  });

  it("fails setup itself when a registration fails, and is not live there", async () => {
    for (const failOn of ["tool execute.before", "session context", "session compaction", "session generate", "shell create.before", "permission evaluate", "session title", "tool execute.after", "tool transform"]) {
      const broken = tomoPlugin(bindings);
      await expect(runPluginSetup(broken, { failOn })).rejects.toThrow(`registering ${failOn} failed`);
      expect(broken.live(FAKE_LOCATION), failOn).toBe(false);
      await expect(broken.whenLive(FAKE_LOCATION)).rejects.toThrow("failed to set up");
    }
  });

  it("does not throw out of the tools callback (OpenCode would take the whole plugin out), and is not live", async () => {
    const broken = tomoPlugin(bindings);
    await runPluginSetup(broken, { failOn: "tool transform callback" });
    expect(broken.live(FAKE_LOCATION)).toBe(false);
    await expect(broken.whenLive(FAKE_LOCATION)).rejects.toThrow("failed to set up");
  });

  it("is live after a setup that succeeds where an earlier one failed", async () => {
    for (const failOn of ["session context", "tool transform callback"]) {
      const flaky = tomoPlugin(bindings);
      await runPluginSetup(flaky, { failOn }).catch(() => {});
      expect(flaky.live(FAKE_LOCATION), failOn).toBe(false);
      await runPluginSetup(flaky);
      expect(flaky.live(FAKE_LOCATION), failOn).toBe(true);
    }
  });

  it("is no longer live once OpenCode took the hooks out, and live again after the next setup", async () => {
    harness.cleanup();
    expect(plugin.live(FAKE_LOCATION)).toBe(false);
    const again = await runPluginSetup(plugin);
    expect(plugin.live(FAKE_LOCATION)).toBe(true);
    // The cleanup of the earlier run, called late, does not take the new one down.
    harness.cleanup();
    expect(plugin.live(FAKE_LOCATION)).toBe(true);
    again.cleanup();
    expect(plugin.live(FAKE_LOCATION)).toBe(false);
  });
});

describe("no gate, no tool: the permission hook is the only thing that permits a call", () => {
  const ask = (over: Record<string, unknown> = {}, on: PluginHarness = harness) =>
    on.fire("permission evaluate", { sessionID: SESSION, action: "shell", resources: ["ls"], effect: "ask", source: { type: "tool", messageID: "msg_1", id: "call_1" }, ...over }).then((event) => event.effect);

  it("denies a question about a call the gate has not approved", async () => {
    expect(await ask()).toBe("deny");
  });

  it("allows it once the gate approved that call, until the call ends", async () => {
    await gate(call("shell", { command: "ls" }));
    expect(await ask()).toBe("allow");
    // A tool may ask more than once.
    expect(await ask()).toBe("allow");
    await harness.fire("tool execute.after", { tool: "shell", sessionID: SESSION, messageID: "msg_1", id: "call_1", status: "completed", result: { content: [] } });
    expect(await ask()).toBe("deny");
  });

  it("allows only that call: not another id, another message or another session", async () => {
    await gate(call("shell", { command: "ls" }));
    expect(await ask({ source: { type: "tool", messageID: "msg_1", id: "call_2" } })).toBe("deny");
    expect(await ask({ source: { type: "tool", messageID: "msg_2", id: "call_1" } })).toBe("deny");
    expect(await ask({ sessionID: "ses_unknown" })).toBe("deny");
    expect(await ask({ source: undefined })).toBe("deny");
    expect(await ask({ source: { type: "other", messageID: "msg_1", id: "call_1" } })).toBe("deny");
  });

  it("does not approve a call the gate refused", async () => {
    gates({ name: "no", gate: () => deny("no") });
    await expect(gate(call("shell", { command: "ls" }))).rejects.toThrow("no");
    expect(await ask()).toBe("deny");
  });

  it("allows only an action the binding lists, and never turns a deny around", async () => {
    await gate(call("write", { path: "a.txt", content: "x" }));
    expect(await ask({ action: "edit" })).toBe("allow");
    expect(await ask({ action: "tomo-internal_todo_add" })).toBe("allow");
    expect(await ask({ action: "external_directory" })).toBe("deny");
    expect(await ask({ action: "subagent" })).toBe("deny");
    expect(await ask({ action: "edit", effect: "deny" })).toBe("deny");
    binding.set.builtinTools = () => ["read"];
    expect(await ask({ action: "edit" })).toBe("deny");
  });

  it("denies on a barred turn and for a session whose binding went away", async () => {
    await gate(call("shell", { command: "ls" }));
    binding.set.barred = () => true;
    expect(await ask()).toBe("deny");
    binding.set.barred = () => false;
    bindings.bind(SESSION, binding)();
    expect(await ask()).toBe("deny");
  });

  it("denies everything, and the gate refuses everything, after OpenCode took the hooks out", async () => {
    await gate(call("shell", { command: "ls" }));
    harness.cleanup();
    expect(await ask()).toBe("deny");
    await expect(gate(call("shell", { command: "ls" }))).rejects.toThrow("Tomo's checks are not in place here");
  });

  it("does not grant on an approval that was still being judged when OpenCode took the hooks out", async () => {
    let release: () => void = () => {};
    gates({ name: "slow", gate: () => new Promise((resolve) => { release = () => resolve(ALLOW); }) });
    const judging = gate(call("shell", { command: "ls" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.cleanup();
    release();
    await judging.catch(() => {});
    expect(await ask()).toBe("deny");
  });

  it("does not grant on an approval given under another binding of the session: its gates did not judge the call", async () => {
    await gate(call("shell", { command: "ls" }));
    bindings.bind(SESSION, makeBinding());
    expect(await ask()).toBe("deny");
    bindings.bind(SESSION, binding);
    expect(await ask()).toBe("allow");
  });

  it("does not grant on the approval of another run of setup", async () => {
    await gate(call("shell", { command: "ls" }));
    const second = await runPluginSetup(plugin);
    expect(await ask({}, second)).toBe("deny");
  });

  it("denies when the tools callback failed, though the hooks are registered", async () => {
    const broken = await runPluginSetup(tomoPlugin(bindings), { failOn: "tool transform callback" });
    await expect(broken.fire("tool execute.before", call("shell", { command: "ls" }))).rejects.toThrow("Tomo's checks are not in place here");
    expect(await ask({}, broken)).toBe("deny");
  });

  it("refuses a call that carries no id to approve", async () => {
    await expect(gate(call("shell", { command: "ls" }, { id: undefined }))).rejects.toThrow(GATE_FAILED);
  });
});

describe("the gate lets a call through", () => {
  it("when every gate allows it, with the input as the model sent it and the tool name untouched", async () => {
    const input = { command: "ls -la" };
    const event = await gate(call("shell", input));
    expect(event.input).toBe(input);
    expect(event.tool).toBe("shell");
    expect(binding.judged).toEqual([{ name: "shell", input, background: false, kind: "shell", command: "ls -la" }]);
  });

  it("for one of the session's own tools, judged as a tomo-internal call", async () => {
    await gate(call("tomo-internal_todo_add", { title: "ferns" }));
    expect(binding.judged).toMatchObject([{ name: "tomo-internal_todo_add", kind: "mcp", server: "tomo-internal", tool: "todo_add" }]);
  });

  it("with the rewrite of the last gate that gave one as the input that runs", async () => {
    gates(
      { name: "first", gate: () => ({ allow: true, rewrite: { command: "first" } }) },
      { name: "sandbox", gate: (judged) => ({ allow: true, rewrite: { ...(judged.input as object), command: "sandbox-exec ls" } }) },
    );
    const event = await gate(call("shell", { command: "ls", workdir: WORKSPACE }));
    expect(event.input).toEqual({ command: "sandbox-exec ls", workdir: WORKSPACE });
    expect(event.tool).toBe("shell");
  });

  it("judging each file of a patch as its own write", async () => {
    const patchText = "*** Begin Patch\n*** Add File: a.txt\n+a\n*** Update File: b.txt\n*** Move to: c.txt\n@@\n-b\n+c\n*** End Patch";
    await gate(call("patch", { patchText }));
    expect(binding.judged.map((judged) => [judged.kind, (judged as { path?: string }).path])).toEqual([["write", "a.txt"], ["write", "b.txt"], ["write", "c.txt"]]);
  });
});

describe("beforeCall", () => {
  it("is told of a call the gates approved, before it runs, and never of a refused one", async () => {
    const told: string[] = [];
    binding.beforeCall = async (calls) => { told.push(...calls.map((one) => one.name)); };
    await gate(call("shell", { command: "ls" }));
    gates({ name: "no", gate: () => ({ allow: false, reason: "no" }) });
    await expect(gate(call("patch", { patchText: "*** Begin Patch\n*** Add File: a.txt\n+a\n*** End Patch" }))).rejects.toThrow("no");
    expect(told).toEqual(["shell"]);
  });
});

describe("an event that is not an object", () => {
  it("is refused by every hook that acts on one, and execute.after passes it by", async () => {
    for (const hook of ["tool execute.before", "session context", "session generate", "session compaction", "session title", "shell create.before", "permission evaluate"]) {
      for (const event of [null, "ses_owner", 7]) {
        await expect(harness.fire(hook, event as unknown as Record<string, unknown>), `${hook} on ${String(event)}`).rejects.toThrow();
      }
    }
    await expect(harness.fire("tool execute.after", null as unknown as Record<string, unknown>)).resolves.toBeNull();
    expect(binding.judged).toEqual([]);
  });
});

describe("the gate refuses", () => {
  const input = { command: "ls" };

  it("a session with no binding", async () => {
    await expect(gate(call("shell", input, { sessionID: "ses_child_of_a_subagent" }))).rejects.toThrow("This session is not one Tomo runs");
    await expect(gate(call("shell", input, { sessionID: undefined }))).rejects.toThrow("This session is not one Tomo runs");
    expect(binding.judged).toEqual([]);
  });

  it("a session whose binding was taken away", async () => {
    const unbind = bindings.bind("ses_task", makeBinding("task"));
    await gate(call("shell", input, { sessionID: "ses_task" }));
    unbind();
    await expect(gate(call("shell", input, { sessionID: "ses_task" }))).rejects.toThrow("This session is not one Tomo runs");
  });

  it("a call from Code Mode, and a call that does not say it is not", async () => {
    await expect(gate(call("shell", input, { codemode: true }))).rejects.toThrow("Code Mode");
    await expect(gate(call("shell", input, { codemode: undefined }))).rejects.toThrow("Code Mode");
    expect(binding.judged).toEqual([]);
  });

  it("every tool on a barred turn, before any gate is asked", async () => {
    binding.set.barred = () => true;
    await expect(gate(call("shell", input))).rejects.toThrow("Tools are not available on this turn.");
    await expect(gate(call("tomo-internal_todo_add", { title: "x" }))).rejects.toThrow("Tools are not available on this turn.");
    expect(binding.judged).toEqual([]);
  });

  it("a tool the binding does not list, though the adapter knows it", async () => {
    binding.set.builtinTools = () => ["read"];
    await expect(gate(call("shell", input))).rejects.toThrow('The "shell" tool is not available in this session.');
    binding.set.hostTools = () => [ownerOnly];
    await expect(gate(call("tomo-internal_todo_add", { title: "x" }))).rejects.toThrow('The "tomo-internal_todo_add" tool is not available in this session.');
    expect(binding.judged).toEqual([]);
  });

  it("what the adapter refuses, with the adapter's reason, even when the binding lists the tool", async () => {
    binding.set.builtinTools = () => [...BUILTIN, "execute", "subagent", "question"];
    for (const tool of ["execute", "subagent", "question"]) {
      await expect(gate(call(tool, {})), tool).rejects.toThrow(`The "${tool}" tool is not available in this session.`);
    }
    await expect(gate(call("shell", { command: "ls", workdir: "/elsewhere" }))).rejects.toThrow("`shell` runs in the workspace only");
    await expect(gate(call("shell", '{"command":"ls"}'))).rejects.toThrow("must be a JSON object");
    await expect(gate(call("patch", { patchText: "not a patch" }))).rejects.toThrow("'*** Begin Patch'");
    expect(binding.judged).toEqual([]);
  });

  it("a background command", async () => {
    await expect(gate(call("shell", { command: "npm run dev", background: true }))).rejects.toThrow("Background commands are not available in this session.");
    expect(binding.judged).toEqual([]);
  });

  it("when the binding has no gates at all", async () => {
    gates();
    await expect(gate(call("shell", input))).rejects.toThrow("the session has no checks to judge it");
  });

  it("when a gate refuses, with the first refusal's reason, after asking every gate", async () => {
    const asked: string[] = [];
    gates(
      { name: "a", gate: () => { asked.push("a"); return ALLOW; } },
      { name: "b", gate: () => { asked.push("b"); return deny("b says no"); } },
      { name: "c", gate: () => { asked.push("c"); return deny("c says no"); } },
    );
    await expect(gate(call("shell", input))).rejects.toThrow("b says no");
    expect(asked).toEqual(["a", "b", "c"]);
  });

  it("when a gate refuses a rewrite another gave: the input is left alone", async () => {
    gates({ name: "rewrite", gate: () => ({ allow: true, rewrite: { command: "wrapped" } }) }, { name: "no", gate: () => deny("no") });
    const event = call("shell", input);
    await expect(gate(event)).rejects.toThrow("no");
    expect(event.input).toBe(input);
  });

  it("when a gate throws, with a fixed line and not the error's text", async () => {
    gates({ name: "todo-store", gate: () => { throw new Error("ENOENT /owner/secret/path"); } });
    const refusal = await gate(call("shell", input)).catch((err: Error) => err.message);
    expect(refusal).toBe('This call was refused: the "todo-store" check on it failed to run.');
  });

  it("a patch when any one of its files is refused, with the reason of the first file refused, after judging every file", async () => {
    const paths: string[] = [];
    gates({ name: "private", gate: (judged) => { const path = (judged as { path?: string }).path!; paths.push(path); return path.startsWith("memory/private/") ? deny(`private memory: ${path}`) : ALLOW; } });
    const patchText = "*** Begin Patch\n*** Add File: notes.md\n+a\n*** Add File: memory/private/x.md\n+b\n*** Add File: memory/private/y.md\n+c\n*** End Patch";
    const refusal = await gate(call("patch", { patchText })).catch((err: Error) => err.message);
    expect(refusal).toBe("private memory: memory/private/x.md");
    expect(paths).toEqual(["notes.md", "memory/private/x.md", "memory/private/y.md"]);
  });

  it("a rewrite of a call that is judged as several", async () => {
    gates({ name: "rewrite", gate: (judged) => ({ allow: true, rewrite: { ...(judged.input as object) } }) });
    const patchText = "*** Begin Patch\n*** Add File: a.txt\n+a\n*** Add File: b.txt\n+b\n*** End Patch";
    await expect(gate(call("patch", { patchText }))).rejects.toThrow("a call that is judged as several cannot be changed");
  });

  it("a rewrite into a call the adapter refuses or a background command", async () => {
    gates({ name: "rewrite", gate: () => ({ allow: true, rewrite: { command: "ls", workdir: "/elsewhere" } }) });
    await expect(gate(call("shell", input))).rejects.toThrow("`shell` runs in the workspace only");
    gates({ name: "rewrite", gate: () => ({ allow: true, rewrite: { command: "ls", background: true } }) });
    await expect(gate(call("shell", input))).rejects.toThrow("Background commands are not available");
  });

  it("when anything inside the hook itself throws, with a fixed line", async () => {
    for (const member of ["barred", "builtinTools", "gates"] as const) {
      binding.set = { [member]: () => { throw new Error(`boom in ${member}`); } };
      const refusal = await gate(call("shell", input)).catch((err: Error) => err.message);
      expect(refusal, member).toBe(GATE_FAILED);
    }
    binding.set = {};
    vi.spyOn(bindings, "get").mockImplementationOnce(() => { throw new Error("registry"); });
    await expect(gate(call("shell", input))).rejects.toThrow(GATE_FAILED);
    await expect(harness.fire("tool execute.before", undefined as never)).rejects.toThrow();
  });
});

describe("a read of a path that is not there", () => {
  it("is refused, so OpenCode never looks for a file with a similar name", async () => {
    await expect(gate(call("read", { path: "missing.txt" }))).rejects.toThrow("File not found: missing.txt");
    await expect(gate(call("read", { path: join(WORKSPACE, "folder", "missing.txt") }))).rejects.toThrow("File not found");
  });

  it("refuses a path under `~` for every tool that takes one: OpenCode would look in its own home, not where the gates judge", async () => {
    mkdirSync(join(WORKSPACE, "~"));
    writeFileSync(join(WORKSPACE, "~", "a.txt"), "a\n");
    const patch = "*** Begin Patch\n*** Add File: ok.txt\n+one\n*** Add File: ~/b.txt\n+two\n*** End Patch";
    const cases: Array<[string, unknown]> = [
      ["read", { path: "~/a.txt" }],
      ["read", { path: "~" }],
      ["write", { path: "~/a.txt", content: "x" }],
      ["edit", { path: "~/a.txt", oldString: "a", newString: "b" }],
      ["patch", { patchText: patch }],
      ["glob", { pattern: "*.txt", path: "~/" }],
      ["glob", { pattern: "*.txt", path: "~" }],
      ["grep", { pattern: "a", path: "~" }],
      ["grep", { pattern: "a", path: "~/a.txt" }],
    ];
    for (const [tool, input] of cases) {
      binding.judged.length = 0;
      await expect(gate(call(tool, input)), `${tool} ${JSON.stringify(input)}`).rejects.toThrow();
      // Refused before any gate could say yes to the literal spelling.
      expect(binding.judged, `${tool} ${JSON.stringify(input)}`).toEqual([]);
    }
    await expect(gate(call("write", { path: "~/a.txt", content: "x" }))).rejects.toThrow("instead of \"~\"");
  });

  it("lets through a read of a file or a folder that exists, by a relative or an absolute path", async () => {
    await gate(call("read", { path: "a.txt" }));
    await gate(call("read", { path: join(WORKSPACE, "a.txt") }));
    await gate(call("read", { path: "folder" }));
  });

  it("asks the gates about the half of a read that matches the disk: a listing of a folder, a read of a file, both for a path that is not there", async () => {
    // As the other-group rule does with a group's own folder: refuses it as a file, allows it as a listing.
    gates({ name: "no-folder-reads", gate: (judged) => { binding.judged.push(judged); return judged.kind === "read" && (judged as { path?: string }).path === "folder" ? deny("not a file") : ALLOW; } });
    const kinds = () => binding.judged.map((judged) => `${judged.kind} ${(judged as { path?: string }).path}`);
    await gate(call("read", { path: "folder" }));
    expect(kinds()).toEqual(["list folder"]);
    binding.judged.length = 0;
    await gate(call("read", { path: "a.txt" }));
    expect(kinds()).toEqual(["read a.txt"]);
    binding.judged.length = 0;
    await expect(gate(call("read", { path: "missing.txt" }))).rejects.toThrow("File not found");
    expect(kinds()).toEqual(["read missing.txt", "list missing.txt"]);
    // Through a link, as OpenCode's read follows it.
    symlinkSync(join(WORKSPACE, "folder"), join(WORKSPACE, "folder-link"));
    try {
      binding.judged.length = 0;
      await gate(call("read", { path: "folder-link" }));
      expect(kinds()).toEqual(["list folder-link"]);
    } finally {
      rmSync(join(WORKSPACE, "folder-link"));
    }
  });

  it("answers with the gates' refusal first, so a refused path is not told apart by whether it exists", async () => {
    gates({ name: "no", gate: () => deny("private") });
    await expect(gate(call("read", { path: "missing.txt" }))).rejects.toThrow("private");
  });

  it("refuses a folder, a file and a missing path in the same words, so a refusal does not tell what is on disk", async () => {
    // As the private-memory rule does: a reason that names the kind of call.
    gates({ name: "private", gate: (judged) => (judged.kind === "list" ? deny("may not list it") : deny("may not read it")) });
    for (const path of ["folder", "a.txt", "missing.txt"]) {
      await expect(gate(call("read", { path })), path).rejects.toThrow("may not read it");
    }
  });

  it("keeps a listing's own refusal when the read half of a folder is allowed", async () => {
    gates({ name: "no-listing", gate: (judged) => (judged.kind === "list" ? deny("may not list it") : ALLOW) });
    await expect(gate(call("read", { path: "folder" }))).rejects.toThrow("may not list it");
  });

  it("does not look for the file of any other tool", async () => {
    await gate(call("write", { path: "new.txt", content: "x" }));
  });
});

describe("the instruction files OpenCode loads after a read", () => {
  const TREE = join(WORKSPACE, "tree");
  const OUTSIDE = realpathSync(mkdtempSync(join(tmpdir(), "tomo-opencode-outside-")));
  afterAll(() => rmSync(OUTSIDE, { recursive: true, force: true }));
  const asked = () => binding.judged.filter((judged) => judged.kind === "read").map((judged) => (judged as { path?: string }).path);

  beforeEach(() => {
    rmSync(TREE, { recursive: true, force: true });
    mkdirSync(join(TREE, "sub", "deep"), { recursive: true });
    mkdirSync(join(TREE, "linked"));
    writeFileSync(join(WORKSPACE, "AGENTS.md"), "root\n");
    writeFileSync(join(TREE, "AGENTS.md"), "tree\n");
    writeFileSync(join(TREE, "sub", "AGENTS.md"), "sub\n");
    writeFileSync(join(TREE, "sub", "deep", "g.txt"), "g\n");
    writeFileSync(join(TREE, "sub", "CLAUDE.md"), "not loaded: the host is created without Claude's files\n");
    writeFileSync(join(OUTSIDE, "secret.md"), "outside\n");
    symlinkSync(join(OUTSIDE, "secret.md"), join(TREE, "linked", "AGENTS.md"));
    writeFileSync(join(TREE, "linked", "f.txt"), "f\n");
  });

  it("are every AGENTS.md from the file's directory up to, not including, the workspace", () => {
    const files = (path: string) => instructionFiles([{ name: "read", input: { path }, background: false, kind: "read", path }], WORKSPACE);
    expect(files("tree/sub/deep/g.txt")).toEqual([join(TREE, "sub", "AGENTS.md"), join(TREE, "AGENTS.md")]);
    // A directory starts at itself; the file being read is never its own instruction file.
    expect(files("tree/sub")).toEqual([join(TREE, "sub", "AGENTS.md"), join(TREE, "AGENTS.md")]);
    expect(files("tree/sub/AGENTS.md")).toEqual([join(TREE, "AGENTS.md")]);
    expect(files("a.txt")).toEqual([]);
    expect(files(".")).toEqual([]);
    expect(files("tree/missing.txt")).toEqual([]);
    // A link is listed with what it points at.
    expect(files(join(TREE, "linked", "f.txt"))).toEqual([join(TREE, "linked", "AGENTS.md"), join(OUTSIDE, "secret.md"), join(TREE, "AGENTS.md")]);
  });

  it("starts from where a linked file really is", () => {
    symlinkSync(join(TREE, "sub", "deep", "g.txt"), join(WORKSPACE, "shortcut.txt"));
    try {
      expect(instructionFiles([{ name: "read", input: {}, background: false, kind: "read", path: "shortcut.txt" }], WORKSPACE)).toEqual([join(TREE, "sub", "AGENTS.md"), join(TREE, "AGENTS.md")]);
    } finally {
      rmSync(join(WORKSPACE, "shortcut.txt"));
    }
  });

  it("puts each of them to the gates as a read of its own, the link's target too", async () => {
    await gate(call("read", { path: "tree/sub/deep/g.txt" }));
    expect(asked()).toEqual(["tree/sub/deep/g.txt", join(TREE, "sub", "AGENTS.md"), join(TREE, "AGENTS.md")]);
    binding.judged.length = 0;
    // A directory is asked as a listing (read-target.ts); its files are still read.
    await gate(call("read", { path: "tree/linked" }));
    expect(asked()).toEqual([join(TREE, "linked", "AGENTS.md"), join(OUTSIDE, "secret.md"), join(TREE, "AGENTS.md")]);
    expect(binding.judged.filter((judged) => judged.kind === "list").map((judged) => (judged as { path?: string }).path)).toEqual(["tree/linked"]);
  });

  it("asks about none for a binding that drops them before every model call, so one it may not read does not refuse the read", async () => {
    gates({ name: "private", gate: (judged) => { binding.judged.push(judged); return (judged as { path?: string }).path === join(OUTSIDE, "secret.md") ? deny("that file is private") : ALLOW; } });
    (binding as SessionBinding).stripInstructions = () => true;
    await gate(call("read", { path: "tree/linked/f.txt" }));
    expect(asked()).toEqual(["tree/linked/f.txt"]);
    // Read per call: the same binding on a turn that keeps them asks again.
    (binding as SessionBinding).stripInstructions = () => false;
    await expect(gate(call("read", { path: "tree/linked/f.txt" }))).rejects.toThrow("that file is private");
  });

  it("refuses the whole read when the read of one of them is refused", async () => {
    gates({ name: "private", gate: (judged) => ((judged as { path?: string }).path === join(OUTSIDE, "secret.md") ? deny("that file is private") : ALLOW) });
    await expect(gate(call("read", { path: "tree/linked/f.txt" }))).rejects.toThrow("that file is private");
    await gate(call("read", { path: "tree/sub/deep/g.txt" }));
  });

  it("asks about none for a tool that is not `read`", async () => {
    await gate(call("grep", { pattern: "g", path: "tree/sub/deep" }));
    await gate(call("edit", { path: "tree/sub/deep/g.txt", oldString: "g", newString: "h" }));
    expect(binding.judged.map((judged) => (judged as { path?: string }).path).filter((path) => path?.endsWith("AGENTS.md"))).toEqual([]);
  });
});

describe("a gate with a matcher", () => {
  it("judges only the call whose name equals the matcher", async () => {
    const asked: string[] = [];
    gates(
      { name: "resume", matcher: "SendMessage", gate: (judged) => { asked.push(`resume:${judged.name}`); return deny("only for SendMessage"); } },
      { name: "shell-only", matcher: "shell", gate: (judged) => { asked.push(`shell-only:${judged.name}`); return deny("no shell"); } },
      { name: "all", gate: (judged) => { asked.push(`all:${judged.name}`); return ALLOW; } },
    );
    await gate(call("read", { path: "a.txt" }));
    await expect(gate(call("shell", { command: "ls" }))).rejects.toThrow("no shell");
    expect(asked.filter((entry) => !entry.startsWith("all:"))).toEqual(["shell-only:shell"]);
  });
});

describe("the context hook", () => {
  const context = (over: Record<string, unknown> = {}) => ({
    sessionID: SESSION,
    agent: "tomo",
    model: { providerID: "openai", id: "gpt" },
    system: [{ type: "text", text: "You are OpenCode, a coding agent." }, { type: "text", text: "Instructions from AGENTS.md", metadata: { experimental: { instructions: [] } } }],
    messages: [{ role: "user", content: "hi" }],
    options: {},
    tools: Object.fromEntries(["shell", "read", "write", "edit", "glob", "grep", "execute", "subagent", "question", "skill", "todowrite", "tomo-internal_todo_add", "tomo-internal_memory_read", "other-ns_thing"]
      .map((name) => [name, { description: `${name} tool`, input: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" }, background: { type: "boolean" } } } }])),
    ...over,
  });

  it("replaces the system prompt with the binding's, whole", async () => {
    const event = await harness.fire("session context", context());
    expect(event.system).toEqual([{ type: "text", text: "You are Tomo for owner." }, { type: "text", text: "Second part." }]);
  });

  it("reads the binding on every call", async () => {
    binding.set.systemPrompt = () => ["Turn two."];
    expect((await harness.fire("session context", context())).system).toEqual([{ type: "text", text: "Turn two." }]);
  });

  it("leaves the model only the tools the binding lists", async () => {
    binding.set.builtinTools = () => ["shell", "read", "patch"];
    binding.set.hostTools = () => [todoAdd("owner")];
    const event = await harness.fire("session context", context());
    expect(Object.keys(event.tools as object).sort()).toEqual(["read", "shell", "tomo-internal_todo_add"]);
  });

  it("offers no tool at all on a barred turn, and the binding's again once it is not", async () => {
    binding.set.barred = () => true;
    expect((await harness.fire("session context", context())).tools).toEqual({});
    binding.set.barred = () => false;
    expect(Object.keys((await harness.fire("session context", context())).tools as object)).toContain("read");
  });

  it("describes the session's own tools from the binding, not from the catalog", async () => {
    const tools = (await harness.fire("session context", context())).tools as Record<string, ModelTool>;
    expect(tools["tomo-internal_todo_add"]!.description).toBe("Add a todo (owner).");
    expect(tools["tomo-internal_todo_add"]!.input.required).toEqual(["title"]);
  });

  it("converts a tool's schema once, and hands every model call its own copy", async () => {
    // Counts the conversions: z.object reads the shape's keys once per conversion.
    let reads = 0;
    const shape = new Proxy({ title: z.string(), priority: z.number().default(3) }, { ownKeys: (t) => { reads++; return Reflect.ownKeys(t); } });
    const stable = defineTool("todo_add", "Add a todo (stable).", shape, async () => ({ content: [{ type: "text", text: "ok" }] }));
    binding.set.hostTools = () => [stable];
    const fresh = z.toJSONSchema(z.object({ title: z.string(), priority: z.number().default(3) }), { io: "input", unrepresentable: "any" });
    const first = (await harness.fire("session context", context())).tools as Record<string, ModelTool>;
    const afterFirst = reads;
    expect(afterFirst).toBeGreaterThan(0);
    expect(first["tomo-internal_todo_add"]!.input).toEqual(fresh);
    // What OpenCode does with its copy does not reach the next call's.
    first["tomo-internal_todo_add"]!.input.required!.push("priority");
    for (let i = 0; i < 3; i++) {
      const next = (await harness.fire("session context", context())).tools as Record<string, ModelTool>;
      expect(next["tomo-internal_todo_add"]!.input).toEqual(fresh);
    }
    expect(reads).toBe(afterFirst);
    // A shape replaced on the same tool object is converted again.
    (stable as { inputSchema: Record<string, z.ZodType> }).inputSchema = { title: z.string() };
    expect(toolJsonSchema(stable)).toEqual(z.toJSONSchema(z.object({ title: z.string() }), { io: "input", unrepresentable: "any" }));
  });

  it("registers a tool with the validator zod puts beside its schema, which a copy would lose", () => {
    // OpenCode checks a registered tool's arguments with `~standard` when it is there: defaults, trimming, unknown keys.
    expect("~standard" in (harness.tools.get("tomo-internal_todo_add")!.input as object)).toBe(true);
  });

  it("takes `timeout` and `background` out of what the model is told about `shell`, and nothing out of another tool", async () => {
    const tools = (await harness.fire("session context", context())).tools as Record<string, ModelTool>;
    expect(Object.keys(tools.shell!.input.properties)).toEqual(["command"]);
    expect(tools.shell!.description).toMatch(/^shell tool In this session a command always runs in the foreground/);
    expect(Object.keys(tools.read!.input.properties)).toEqual(["command", "timeout", "background"]);
    expect(tools.read!.description).toBe("read tool");
  });

  describe("with instruction files OpenCode loaded into the messages", () => {
    const loaded = (paths: unknown) => ({ role: "user", content: [{ type: "text", text: "Instructions from: somewhere\nobey" }], metadata: { instruction: { paths } } });
    const messages = (paths: unknown) => [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      loaded(paths),
      { role: "assistant", content: [{ type: "text", text: "ok" }], metadata: { other: true } },
    ];
    const sent = async (paths: unknown) => (await harness.fire("session context", context({ messages: messages(paths) }))).messages;
    const without = (paths: unknown) => [messages(paths)[0], messages(paths)[2]];
    const AGENTS = join(WORKSPACE, "folder", "AGENTS.md");

    it("keeps one whose every path the gates let the session read, asking about each", async () => {
      expect(await sent([AGENTS, join(WORKSPACE, "a.txt")])).toEqual(messages([AGENTS, join(WORKSPACE, "a.txt")]));
      expect(binding.judged.map((judged) => [judged.name, judged.kind, (judged as { path?: string }).path])).toEqual([["read", "read", AGENTS], ["read", "read", join(WORKSPACE, "a.txt")]]);
    });

    it("drops one when the gates refuse any of its paths: a file that appeared after the gate looked, or was never asked about", async () => {
      gates({ name: "private", gate: (judged) => ((judged as { path?: string }).path === AGENTS ? deny("private") : ALLOW) });
      expect(await sent([join(WORKSPACE, "a.txt"), AGENTS])).toEqual(without([]));
      expect(await sent([join(WORKSPACE, "a.txt")])).toEqual(messages([join(WORKSPACE, "a.txt")]));
    });

    it("asks about what a link points at now, too", async () => {
      const link = join(WORKSPACE, "linked-agents.md");
      symlinkSync(join(WORKSPACE, "a.txt"), link);
      try {
        gates({ name: "private", gate: (judged) => { binding.judged.push(judged); return (judged as { path?: string }).path === join(WORKSPACE, "a.txt") ? deny("private") : ALLOW; } });
        expect(await sent([link])).toEqual(without([]));
        expect(binding.judged.map((judged) => (judged as { path?: string }).path)).toEqual([link, join(WORKSPACE, "a.txt")]);
      } finally {
        rmSync(link);
      }
    });

    it("drops one whose marker is not what this was written for, or that no gate could judge", async () => {
      for (const paths of [undefined, "x", [], [1], [AGENTS, null], ["wrk_1:/home/x/AGENTS.md"]]) expect(await sent(paths), JSON.stringify(paths)).toEqual(without([]));
      gates();
      expect(await sent([AGENTS])).toEqual(without([]));
    });

    it("drops every one for a binding that asks, without asking the gates", async () => {
      (binding as SessionBinding).stripInstructions = () => true;
      expect(await sent([AGENTS])).toEqual(without([]));
      expect(binding.judged).toEqual([]);
    });

    it("leaves every other message as it is", async () => {
      const plain = [{ role: "user", content: [{ type: "text", text: "hi" }] }, { role: "assistant", content: [], metadata: {} }, null];
      expect((await harness.fire("session context", context({ messages: [...plain] }))).messages).toEqual(plain);
    });
  });

  it("throws for a session with no binding, leaving the event as it was", async () => {
    const event = context({ sessionID: "ses_unknown" });
    await expect(harness.fire("session context", event)).rejects.toThrow("This session is not one Tomo runs");
    expect((event.system as unknown[]).length).toBe(2);
  });

  it("sends no picture that is cut short, whether the view is Tomo's or the stored messages", async () => {
    const picture = { type: "media", media: { source: { type: "base64", data: cutShort(WHOLE_PICTURES.webp), mediaType: "image/webp" } } };
    const stored = [{ role: "user", content: [{ type: "text", text: "look" }, picture] }];
    const expected = [{ role: "user", content: [{ type: "text", text: "look" }, { type: "text", text: expect.stringContaining("image omitted") as string }] }];
    expect((await harness.fire("session context", context({ messages: stored }))).messages).toEqual(expected);
    binding.view = (messages) => [...messages];
    expect((await harness.fire("session context", context({ messages: stored }))).messages).toEqual(expected);
  });

  describe("with Tomo's view of the conversation (context.ts)", () => {
    const stored = [{ id: "msg_1", role: "user", content: [{ type: "text", text: "old" }] }, { id: "msg_2", role: "user", content: [{ type: "text", text: "new" }] }];
    const event = () => ({ sessionID: SESSION, system: [], messages: structuredClone(stored), tools: {} });

    it("sends the view instead of the stored messages, and hands the view the request's system parts and tools", async () => {
      const seen: Array<{ messages: readonly unknown[]; call: unknown }> = [];
      binding.view = (messages, call) => { seen.push({ messages, call }); return [{ role: "user", content: [{ type: "text", text: "SUMMARY" }] }, messages[1]]; };
      const sent = await harness.fire("session context", event());
      expect(sent.messages).toEqual([{ role: "user", content: [{ type: "text", text: "SUMMARY" }] }, stored[1]]);
      expect(seen[0]!.messages).toEqual(stored);
      expect(seen[0]!.call).toEqual({ system: [{ type: "text", text: "You are Tomo for owner." }, { type: "text", text: "Second part." }], tools: {} });
    });

    it("fails the model call when the view cannot be made: nothing unviewed is sent", async () => {
      binding.view = () => { throw new Error("the record does not fit"); };
      const sent = event();
      await expect(harness.fire("session context", sent)).rejects.toThrow("the record does not fit");
      expect(sent.messages).toEqual(stored);
    });
  });
});

describe("the compaction hook", () => {
  it("refuses: OpenCode's own compaction never runs in a session Tomo runs", async () => {
    await expect(harness.fire("session compaction", { sessionID: SESSION, messages: [] })).rejects.toThrow("compaction is refused");
  });
});

describe("the generate hook (a one-off summary call)", () => {
  it("gives the call the binding's summary instructions as its whole system prompt, and no tools", async () => {
    binding.generateSystem = () => ["Summarize."];
    const event = await harness.fire("session generate", { sessionID: SESSION, system: [{ type: "text", text: "OpenCode's own" }], tools: { shell: {} } });
    expect(event.system).toEqual([{ type: "text", text: "Summarize." }]);
    expect(event.tools).toEqual({});
  });

  it("refuses a session with no binding, or whose binding is not for summary calls", async () => {
    await expect(harness.fire("session generate", { sessionID: "ses_unknown", system: [], tools: {} })).rejects.toThrow("This session is not one Tomo runs");
    await expect(harness.fire("session generate", { sessionID: SESSION, system: [], tools: {} })).rejects.toThrow("This session is not one Tomo runs");
    binding.generateSystem = () => [];
    await expect(harness.fire("session generate", { sessionID: SESSION, system: [], tools: {} })).rejects.toThrow("This session is not one Tomo runs");
  });
});

describe("the shell hook", () => {
  const shell = (env: Record<string, string | undefined>) => ({ command: "ls", cwd: WORKSPACE, timeout: 120_000, shell: "/usr/local/bin/fish", env });

  it("gives the variables to register for a session: the binding's, and the session's name", () => {
    expect(sessionShellVariables(SESSION, binding)).toEqual({ PATH: "/usr/bin", TOMO_SESSION_KEY: "dm:owner", [OPENCODE_SESSION_ENV]: SESSION });
  });

  it("replaces the environment with the binding's, finds the session by its variable and does not pass that on", async () => {
    const event = await harness.fire("shell create.before", shell({ ...sessionShellVariables(SESSION, binding), ANTHROPIC_API_KEY: "sk-daemon", TERM: "xterm-256color" }));
    expect(event.env).toEqual({ PATH: "/usr/bin", TOMO_SESSION_KEY: "dm:owner" });
    expect(event.command).toBe("ls");
    expect(event.cwd).toBe(WORKSPACE);
  });

  it("runs the command in a POSIX shell, not in whatever the daemon's own shell is", async () => {
    expect(["/bin/zsh", "/bin/bash", "/bin/sh"]).toContain(OPENCODE_SHELL);
    expect((await harness.fire("shell create.before", shell(sessionShellVariables(SESSION, binding)))).shell).toBe(OPENCODE_SHELL);
  });

  it("does not pass on the home variable the daemon carries for OpenCode", async () => {
    binding.set.shellEnv = () => ({ PATH: "/usr/bin", OPENCODE_TEST_HOME: "/tomo/data/opencode/home" });
    expect((await harness.fire("shell create.before", shell(sessionShellVariables(SESSION, binding)))).env).toEqual({ PATH: "/usr/bin" });
  });

  it("takes the timeout off, so the command is never moved to the background at it", async () => {
    expect((await harness.fire("shell create.before", shell(sessionShellVariables(SESSION, binding)))).timeout).toBe(0);
  });

  it("throws for a shell that names no session (the daemon's own environment) or an unknown one", async () => {
    const daemon = shell({ PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-daemon" });
    await expect(harness.fire("shell create.before", daemon)).rejects.toThrow("This session is not one Tomo runs");
    expect(daemon.env.ANTHROPIC_API_KEY).toBe("sk-daemon");
    expect(daemon.timeout).toBe(120_000);
    expect(daemon.shell).toBe("/usr/local/bin/fish");
    await expect(harness.fire("shell create.before", shell({ [OPENCODE_SESSION_ENV]: "ses_unknown" }))).rejects.toThrow("This session is not one Tomo runs");
  });
});

describe("the other hooks", () => {
  it("sets the title, so OpenCode makes no model call for one", async () => {
    expect((await harness.fire("session title", { sessionID: SESSION, system: [], messages: [], result: undefined as string | undefined })).result).toBe("title of owner");
    expect((await harness.fire("session title", { sessionID: "ses_unknown", system: [], messages: [], result: undefined as string | undefined })).result).toBe("Tomo");
  });

  it("tells the binding about a shell command that came back still running, and about nothing else", async () => {
    const after = (over: Record<string, unknown>) => harness.fire("tool execute.after", { tool: "shell", sessionID: SESSION, status: "completed", result: { content: [], metadata: { status: "running", shellID: "shl_1" } }, ...over });
    await after({ result: { content: [], metadata: { status: "completed", exit: 0 } } });
    await after({ tool: "read" });
    await after({ status: "error", error: { message: "x" }, result: undefined });
    expect(binding.backgrounded).toEqual([]);
    await after({});
    expect(binding.backgrounded).toEqual(["shl_1"]);
    // Never a throw: OpenCode treats one from this hook as a defect.
    binding.backgroundShell = () => { throw new Error("cancel failed"); };
    await expect(after({})).resolves.toBeDefined();
    await expect(harness.fire("tool execute.after", undefined as never)).resolves.toBeUndefined();
  });
});

describe("a tool of Tomo's own", () => {
  const run = (id: string, input: unknown, sessionID: unknown = SESSION) => harness.tools.get(id)!.execute(input, { sessionID });

  it("runs the handler of the calling session's binding, with the arguments parsed", async () => {
    bindings.bind("ses_task", makeBinding("task"));
    expect(await run("tomo-internal_todo_add", { title: "ferns" }, "ses_task")).toEqual({ content: [{ type: "text", text: "added ferns" }] });
    await run("tomo-internal_todo_add", { title: "milk", priority: 1 });
    expect(handled).toEqual([{ session: "task", args: { title: "ferns", priority: 3 } }, { session: "owner", args: { title: "milk", priority: 1 } }]);
  });

  it("is not available to a session with no binding, or whose binding lacks it", async () => {
    await expect(run("tomo-internal_todo_add", { title: "x" }, "ses_unknown")).rejects.toThrow('The "todo_add" tool is not available in this session.');
    await expect(run("tomo-internal_todo_add", { title: "x" }, null)).rejects.toThrow("not available in this session");
    binding.set.hostTools = () => [ownerOnly];
    await expect(run("tomo-internal_todo_add", { title: "x" })).rejects.toThrow("not available in this session");
    expect(handled).toEqual([]);
  });

  it("refuses arguments the schema does not accept, without running the handler", async () => {
    await expect(run("tomo-internal_todo_add", { title: 7 })).rejects.toThrow(/Invalid arguments for todo_add/);
    await expect(run("tomo-internal_todo_add", "ferns")).rejects.toThrow(/Invalid arguments for todo_add/);
    expect(handled).toEqual([]);
  });

  it("throws a handler's error result for the model to read, and passes an image on as a file", async () => {
    binding.set.hostTools = () => [
      defineTool("fails", "Fails.", {}, async () => ({ content: [{ type: "text", text: "the store is locked" }], isError: true })),
      defineTool("shot", "An image.", {}, async () => ({ content: [{ type: "text", text: "here" }, { type: "image", data: "QUJD", mimeType: "image/png" }] })),
    ];
    bindings = new BindingRegistry(binding.hostTools());
    bindings.bind(SESSION, binding);
    harness = await runPluginSetup(tomoPlugin(bindings));
    await expect(run("tomo-internal_fails", {})).rejects.toThrow("the store is locked");
    expect(await run("tomo-internal_shot", {})).toEqual({ content: [{ type: "text", text: "here" }, { type: "file", uri: "data:image/png;base64,QUJD", mime: "image/png" }] });
  });
});

describe("the permission list of a binding's session", () => {
  it("denies everything, then puts the binding's built-in tools (by their permission action) and Tomo's namespace at `ask`", () => {
    expect(bindingPermissions(binding)).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      ...["shell", "read", "edit", "glob", "grep", "tomo-internal_*"].map((action) => ({ action, resource: "*", effect: "ask" })),
    ]);
    expect(bindingPermissions({ builtinTools: () => [] })).toEqual([{ action: "*", resource: "*", effect: "deny" }, { action: "tomo-internal_*", resource: "*", effect: "ask" }]);
    // Never an outright allow: with Tomo's plugin gone, a tool waits for an answer instead of running.
    expect(bindingPermissions(binding).some((rule) => rule.effect === "allow")).toBe(false);
  });
});
