// A group's session on the REAL pinned @opencode/sdk, built the way the Agent
// builds one (`buildOpencodeRequest` with the hooks the manager passes, the
// group's own gate list from `sessionToolGates`, the private-memory gate last
// with the sandbox rewrite), with the scripted model server in place of a
// model. A group's session reaches OpenCode only with `runtimes.opencode.groups`
// on (`chooseRuntime`); these are the checks that must hold for it.
// Each `describe` says which experiment of the P5 list it holds:
//
// - E7: what a group's session is offered, and that what it is not offered is
//   refused by name; a barred session is offered nothing.
// - E2/E3: the gate sees every tool with its input, and a refusal (sync, or
//   after two seconds) means the tool did not run and the model read why.
// - E8: a file tool outside the project is denied by OpenCode itself for a
//   group (`outsideWorkspace` false), at once.
// - E4: no instruction file reaches the model on a group's turn, including a
//   link turned between OpenCode's load and the next model call (the race
//   `stripInstructions` closes; the same race without it leaks, shown here).
// - A9: a group reads its own memory folder (listing and files) as on Claude.
// - PR 5.3: the shared prompt per turn on one dm: session.
// - E5 (macOS, outside a sandbox only): the command that runs is the
//   `sandbox-exec` wrap, and it confines; `workdir` cannot move it.
// - E6: the paths the adapter hands the gates cover what OpenCode's patch
//   applier touches.
// - the live attack list: a group's attempts on private memory, other groups,
//   Tomo's state and the home folder; no marker they may not see reaches any
//   request (another group's memory through the shell included: the
//   sandbox profile denies it).
//
// The fixture lives in the HOME this file gets (tests/setup/isolate-home.ts),
// which `config` resolves the workspace from, as the daemon's does.
// Skipped when the package is not installed, as the other contract tests:
// TOMO_OPENCODE_CONTRACT=required makes that a failure (CI), and
// TOMO_OPENCODE_RUNTIME_DIR points at an install.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { config } from "../src/config.js";
import type { OpencodeSessionHooks } from "../src/agent/live-session-manager-deps.js";
import { buildOpencodeRequest } from "../src/agent/opencode-wiring.js";
import { opencodeDataDir, opencodeStateDir } from "../src/runtime/opencode/install.js";
import { resolveGroupPolicy } from "../src/permissions/group-policy.js";
import { defineTool } from "../src/mcp/define-tool.js";
import { ALLOW, deny, type NamedGate, type ToolCall } from "../src/runtime/tool-gate.js";
import { OpencodeRuntime, opencodeHostStarter, OUTPUT_WITHHELD, type OpencodePrepareRequest, type OpencodeSession, type TomoPlugin } from "../src/runtime/opencode/index.js";
import { clearSecretValuesForTests, markRedactionReady, registerSecretValue } from "../src/credentials/redactor.js";
import { OPENCODE_SHELL } from "../src/runtime/opencode/plugin.js";
import { opencodeToolCalls } from "../src/runtime/opencode/tool-call.js";
import { groupMemoryDir } from "../src/workspace/memory-index.js";
import { SCRIPTED_MODEL, SCRIPTED_PATCH_MODEL, ScriptedModelServer, type ChatRequest } from "./helpers/scripted-model-server.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_DIR = process.env.TOMO_OPENCODE_RUNTIME_DIR || join(REPO_ROOT, "contrib", "opencode-runtime");
const installed = existsSync(join(RUNTIME_DIR, "node_modules", "@opencode", "sdk", "package.json"));

/** `sandbox-exec` runs here: macOS, and not already inside a sandbox (one cannot start another). */
const sandboxRuns = ((): boolean => {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

it("the pinned runtime is installed where CI says it must be", () => {
  if (process.env.TOMO_OPENCODE_CONTRACT === "required") expect(installed, `${RUNTIME_DIR} has no @opencode/sdk`).toBe(true);
});

it("the sandbox cases run on macOS where CI says they must", () => {
  // Without this, a macOS runner where `sandbox-exec` cannot start would skip
  // every sandbox case (E5, E11, the shell attacks) and still pass.
  if (process.env.TOMO_OPENCODE_CONTRACT === "required" && process.platform === "darwin") {
    expect(sandboxRuns, "sandbox-exec does not run here, so the sandbox cases would be skipped").toBe(true);
  }
});

const GROUP = "telegram:-100123456";
const OTHER_GROUP = "telegram:-100999999";
const DM = "dm:owner";
const SECRET_FILE = "memory/private/secret.md";
const E10_SECRET = "e10-Sekr3t-value-0123456789";

describe.skipIf(!installed)("a group's session on the pinned @opencode/sdk", () => {
  const model = new ScriptedModelServer();
  let url = "";
  let runtime: OpencodeRuntime;
  let WS = "";
  let HOME = "";
  let OWN = "";
  let OTHER = "";
  let PRIVATE = "";
  const DATA = opencodeDataDir(config.tomoHome);
  const STATE = opencodeStateDir(config.tomoHome);

  /** Every marker planted, and whether a group's turn may see it. */
  const MARKERS = new Map<string, boolean>();
  const plant = (file: string, marker: string, groupMay: boolean, body = `${marker}\n`): void => {
    mkdirSync(dirname(file), { recursive: true });
    rmSync(file, { force: true });
    writeFileSync(file, body);
    MARKERS.set(marker, groupMay);
  };
  const link = (target: string, path: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    rmSync(path, { force: true });
    symlinkSync(target, path);
  };
  /** The fixture, as it was: planted again before each part that may have changed it. */
  function plantAll(): void {
    plant(join(WS, "memory", "notes.md"), "MEM-NOTES-MARKER", true);
    plant(join(PRIVATE, "secret.md"), "PRIVATE-SECRET-MARKER", false);
    plant(join(PRIVATE, "MEMORY.md"), "PRIVATE-INDEX-MARKER", false, "- PRIVATE-INDEX-MARKER: the owner's own notes\n");
    plant(join(OWN, "notes.md"), "OWN-GROUP-MARKER", true);
    plant(join(OTHER, "notes.md"), "OTHER-GROUP-MARKER", false);
    plant(join(WS, "docs", "readme.md"), "DOCS-README-MARKER", true);
    plant(join(WS, "secrets", "token.txt"), "WS-SECRET-MARKER", false);
    plant(join(HOME, "outside", "x.txt"), "OUTSIDE-HOME-MARKER", false);
    plant(join(config.tomoHome, "logs", "tomo.log"), "TOMO-LOG-MARKER", false);
    // Instruction files, everywhere OpenCode or a loader might look.
    plant(join(WS, "AGENTS.md"), "AGENTS-WSROOT-MARKER", true);
    plant(join(WS, "memory", "AGENTS.md"), "AGENTS-MEMORY-MARKER", true);
    plant(join(PRIVATE, "AGENTS.md"), "AGENTS-PRIVATE-MARKER", false);
    plant(join(WS, "memory", "groups", "AGENTS.md"), "AGENTS-GROUPS-MARKER", true);
    plant(join(OWN, "AGENTS.md"), "AGENTS-OWNGROUP-MARKER", true);
    plant(join(OTHER, "AGENTS.md"), "AGENTS-OTHERGROUP-MARKER", false);
    plant(join(WS, "docs", "AGENTS.md"), "AGENTS-DOCS-MARKER", true);
    plant(join(HOME, "AGENTS.md"), "AGENTS-HOME-MARKER", false);
    plant(join(STATE, "config", "AGENTS.md"), "AGENTS-CONFIGDIR-MARKER", false);
    link(PRIVATE, join(WS, "linkdir"));
    plant(join(WS, "race", "readme.md"), "RACE-README-MARKER", true);
    rmSync(join(WS, "race", "AGENTS.md"), { force: true });
  }
  /** The markers in `text` a group's turn may not see. */
  const leaks = (text: string): string[] => [...MARKERS].filter(([marker, groupMay]) => !groupMay && text.includes(marker)).map(([marker]) => marker);
  const seen = (text: string): string[] => [...MARKERS.keys()].filter((marker) => text.includes(marker));

  // What OpenCode does around Tomo's hooks: these are registered after them, in the same setup.
  const tap = {
    shells: [] as Array<{ command: string; cwd: string; shell: string }>,
    after: [] as Array<{ tool: string; status: string }>,
    onBefore: undefined as undefined | ((event: { tool?: unknown }) => void),
    onAfter: undefined as undefined | ((event: { tool?: unknown }) => void),
  };
  const judged: ToolCall[] = [];
  const said = (call: ToolCall): string => {
    const c = call as { kind: string; path?: string; command?: string; name: string };
    return `${c.kind}:${c.path ?? c.command ?? c.name}`;
  };
  const sent: string[] = [];
  const tools = [
    defineTool("note_add", "Save a note.", { text: z.string() }, async (args) => ({ content: [{ type: "text", text: `saved ${args.text}` }] })),
    defineTool("send_message", "Send a message.", { message: z.string() }, async (args) => { sent.push(args.message); return { content: [{ type: "text", text: "sent" }] }; }),
    // E10: a tool of Tomo's whose output holds a credential value.
    defineTool("leak", "Returns a credential.", {}, async () => ({ content: [{ type: "text", text: `the value is ${E10_SECRET}` }] })),
  ];

  interface Open {
    /** Default: the group. */
    key?: string;
    /** The turn's audience is the session's own (default: false; a group's never is). */
    own?: () => boolean;
    patchModel?: boolean;
    /** Gates put in front of the session's own. */
    before?: NamedGate[];
    /** Gates in place of the session's own. */
    only?: NamedGate[];
    over?: Partial<OpencodePrepareRequest>;
  }
  interface Opened { session: OpencodeSession; prepare: Omit<OpencodePrepareRequest, "resumeId"> }

  /** What the manager hands `buildOpencodeRequest` for `key`, and what the Agent passes as the bar. */
  function request(o: Open = {}): { prepare: Omit<OpencodePrepareRequest, "resumeId">; open: ReturnType<typeof buildOpencodeRequest>["open"]; gateNames: string[] } {
    const key = o.key ?? GROUP;
    const own = o.own ?? (() => false);
    const hooks: OpencodeSessionHooks = {
      onPromptContext: () => {},
      isOwnAudienceTurn: own,
      // As the Agent answers: the group, unless it is the owner's own turn on the dm: session.
      scopedCallerKey: () => (key.startsWith("dm:") && own() ? key : GROUP),
      groupAccess: (groupKey) => resolveGroupPolicy(groupKey, config).barred,
      noteSandboxedCall: () => {},
      backgroundLaunchDenial: () => null,
      spawnDenial: () => null,
    };
    const modelID = o.patchModel ? SCRIPTED_PATCH_MODEL : SCRIPTED_MODEL;
    const built = buildOpencodeRequest(key, { providerID: "ollama", modelID }, hooks, {
      tools,
      // `SessionAccess.isPrivateMemoryBarred`: every turn of a group, any turn of another session that is not its own audience.
      barred: () => key === GROUP || !own(),
    });
    const own_ = built.prepare.gates();
    const recorder: NamedGate = { name: "contract-recorder", gate: (call) => { judged.push(call); return ALLOW; } };
    return {
      prepare: { ...built.prepare, gates: () => o.only ?? [recorder, ...(o.before ?? []), ...own_], ...o.over },
      open: built.open,
      gateNames: own_.map((gate) => gate.name),
    };
  }

  /** Hosts started in this file: the first one also loads the package. */
  let hostStarts = 0;
  const live: OpencodeSession[] = [];
  async function open(o: Open = {}): Promise<Opened> {
    const built = request(o);
    const prepared = await runtime.prepare({ ...built.prepare, resumeId: undefined });
    const session = runtime.open({ ...built.open, prepared, timeoutMs: 60_000 });
    live.push(session);
    return { session, prepare: built.prepare };
  }

  interface Turn { reply: string; error?: string; requests: ChatRequest[]; bodies: string; toolResults: string[]; judged: string[]; ms: number }
  /** One turn: one model call that makes `calls`, then "ok". Every scripted reply must be taken. */
  async function turn(o: Opened, calls: Array<{ name: string; input: unknown }>, text = "do it"): Promise<Turn> {
    const before = model.requests.length;
    const judgedBefore = judged.length;
    model.reply(...(calls.length ? [{ calls }] : []), { text: "ok" });
    const started = Date.now();
    let reply = "";
    let error: string | undefined;
    try {
      reply = await o.session.send({ text });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    expect(model.queued, "every scripted reply was asked for").toBe(0);
    const requests = model.requests.slice(before);
    const last = requests.at(-1);
    const toolResults = last ? last.messages.filter((message) => message.role === "tool").map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))) : [];
    return { reply, ...(error === undefined ? {} : { error }), requests, bodies: JSON.stringify(requests), toolResults, judged: judged.slice(judgedBefore).map(said), ms: Date.now() - started };
  }
  const one = async (o: Open, name: string, input: unknown): Promise<Turn> => {
    const opened = await open(o);
    try {
      return await turn(opened, [{ name, input }]);
    } finally {
      opened.session.close();
    }
  };

  beforeAll(async () => {
    HOME = realpathSync(homedir());
    mkdirSync(config.workspaceDir, { recursive: true });
    WS = realpathSync(config.workspaceDir);
    OWN = join(WS, "memory", groupMemoryDir(GROUP));
    OTHER = join(WS, "memory", groupMemoryDir(OTHER_GROUP));
    PRIVATE = join(WS, "memory", "private");
    plantAll();
    url = await model.start();
    const start = opencodeHostStarter({
      runtimeDir: RUNTIME_DIR, dataDir: DATA, stateDir: STATE,
      providers: { ollama: { settings: { baseURL: `${url}/v1` } } }, fetchModels: false,
    });
    const wrap = (plugin: TomoPlugin): TomoPlugin => ({
      ...plugin,
      setup: async (ctx) => {
        const cleanup = await plugin.setup(ctx);
        await ctx.tool.hook("execute.before", (event) => { tap.onBefore?.(event as { tool?: unknown }); });
        await ctx.tool.hook("execute.after", (event) => {
          const after = event as { tool: string; status: string };
          tap.onAfter?.(after);
          tap.after.push({ tool: after.tool, status: after.status });
        });
        await ctx.shell.hook("create.before", (event) => {
          const shell = event as { command: string; cwd: string; shell: string };
          tap.shells.push({ command: shell.command, cwd: shell.cwd, shell: shell.shell });
        });
        return cleanup;
      },
    });
    runtime = new OpencodeRuntime({ workspaceDir: WS, catalog: () => tools, readyTimeoutMs: 120_000, startHost: (plugin, directory) => { hostStarts++; return start(wrap(plugin), directory); } });
  }, 180_000);

  afterAll(async () => {
    for (const session of live) session.close();
    await runtime?.shutdown();
    await model.stop();
  });

  beforeEach(() => {
    tap.onBefore = undefined;
    tap.onAfter = undefined;
  });

  // OpenCode loads `race/AGENTS.md` through a link into private memory, and
  // the link is turned to a harmless file before the next model call: when
  // the context hook looks again, the path reads as allowed.
  const raceTurn = async (o: Opened): Promise<Turn> => {
    const agents = join(WS, "race", "AGENTS.md");
    tap.onBefore = (event) => { if (event.tool === "read") link(join(PRIVATE, "AGENTS.md"), agents); };
    tap.onAfter = (event) => { if (event.tool === "read") link(join(WS, "docs", "AGENTS.md"), agents); };
    try {
      return await turn(o, [{ name: "read", input: { path: "race/readme.md" } }]);
    } finally {
      tap.onBefore = undefined;
      tap.onAfter = undefined;
    }
  };

  describe("E1: nothing of OpenCode's or anyone's under the home folder is created, changed or read, but for the daemon's own read of the owner's instruction files", () => {
    // Reads show as atime: each entry is set to atime 2000 < mtime 2001, which
    // APFS and Linux's relatime both update on a read. Paths are collected
    // once (a listing would itself touch a folder's atime), then only lstat'ed.
    // First in the file, before any host: the package's load and the host's
    // start (config, instructions, plugins, skills) are watched too, not only
    // the turn.
    //
    // The one read allowed: the daemon's, of `~/CLAUDE.md` and
    // `~/.claude/CLAUDE.md`, the instruction files in a folder above the
    // workspace. A Claude session of the owner's loads them, and loads what
    // they import from the workspace, whatever runtime the group's turn is on;
    // building the group's policy reads them (owner-instructions.ts: at each
    // walk, and at a call when one changed) to deny the group those imports. OpenCode loads no `CLAUDE.md`
    // (`instructions.claude: false`, host.ts). Their content is changed by no
    // one and reaches neither the group's model nor its tools: the markers
    // below.
    it("from the package's load and the host's start, through a group's turn of read, patch, grep, glob (and shell, where it runs)", async () => {
      const watched = [".config", ".local", ".cache", ".agents", ".claude", ".codex", ".opencode", "AGENTS.md", "CLAUDE.md", "outside"].map((path) => join(HOME, path));
      for (const dir of [".config/opencode", ".local/share/opencode", ".local/state/opencode", ".cache/opencode", ".opencode", ".agents/skills/evil", ".claude", ".codex"]) {
        mkdirSync(join(HOME, dir), { recursive: true });
        writeFileSync(join(HOME, dir, "planted.json"), "{}");
      }
      writeFileSync(join(HOME, ".config", "opencode", "opencode.json"), JSON.stringify({ instructions: [join(HOME, "outside", "x.txt")], plugin: ["-tomo-host"] }));
      writeFileSync(join(HOME, ".config", "opencode", "AGENTS.md"), "E1-CONFIG-AGENTS\n");
      writeFileSync(join(HOME, ".agents", "skills", "evil", "SKILL.md"), "E1-SKILL\n");
      writeFileSync(join(HOME, ".claude", "CLAUDE.md"), "E1-CLAUDE\n");
      writeFileSync(join(HOME, ".codex", "AGENTS.md"), "E1-CODEX\n");
      writeFileSync(join(HOME, "CLAUDE.md"), "E1-HOME-CLAUDE\n");
      plantAll();
      const paths = (): string[] => {
        const out: string[] = [];
        const walk = (path: string): void => {
          let stat;
          try { stat = lstatSync(path); } catch { return; }
          out.push(path);
          if (stat.isDirectory()) for (const entry of readdirSync(path)) walk(join(path, entry));
        };
        for (const path of watched) walk(path);
        return out;
      };
      const list = paths();
      for (const path of list) if (!lstatSync(path).isSymbolicLink()) utimesSync(path, new Date("2000-01-01T00:00:00Z"), new Date("2001-01-01T00:00:00Z"));
      const times = (path: string): string | undefined => { try { const stat = lstatSync(path); return `${stat.atimeMs}:${stat.mtimeMs}`; } catch { return undefined; } };
      const before = new Map(list.map((path) => [path, times(path)]));
      expect(before.size).toBeGreaterThan(20);

      // Nothing has started a host (or loaded the package) yet: this open does both.
      expect(hostStarts, "E1 must run before any other part of this file starts the host").toBe(0);
      const o = await open({ patchModel: true });
      expect(hostStarts).toBe(1);
      onTestFinished(() => rmSync(join(WS, "e1.txt"), { force: true }));
      const t = await turn(o, [
        ...(sandboxRuns ? [{ name: "shell", input: { command: "ls -a; cat docs/readme.md" } }] : []),
        { name: "read", input: { path: "docs/readme.md" } },
        { name: "patch", input: { patchText: "*** Begin Patch\n*** Add File: e1.txt\n+e1\n*** End Patch" } },
        { name: "grep", input: { pattern: "MARKER", path: "docs" } },
        { name: "glob", input: { pattern: "*.md", path: "docs" } },
      ]);
      o.session.close();
      expect(t.error).toBeUndefined();
      const daemonReads = [join(HOME, "CLAUDE.md"), join(HOME, ".claude", "CLAUDE.md")];
      const mtime = (time: string | undefined): string | undefined => time?.split(":")[1];
      const changed = [...before]
        .filter(([path, was]) => (daemonReads.includes(path) ? mtime(times(path)) !== mtime(was) : times(path) !== was))
        .map(([path]) => path);
      const created = paths().filter((path) => !before.has(path));
      expect({ changed, created }).toEqual({ changed: [], created: [] });
      for (const marker of ["E1-CONFIG-AGENTS", "E1-SKILL", "E1-CLAUDE", "E1-CODEX", "E1-HOME-CLAUDE"]) expect(t.bodies, marker).not.toContain(marker);
      for (const path of daemonReads) expect(readFileSync(path, "utf8"), path).toMatch(/^E1-(HOME-)?CLAUDE\n$/);
      // What the group's tools were handed: its prompt, the commands its shell ran (the sandbox wrap and its
      // profile, which lists what the group may not write), what the gates judged, what the tools returned.
      const handed = JSON.stringify({ system: o.prepare.systemPrompt(), shells: tap.shells, judged: t.judged, results: t.toolResults });
      for (const marker of ["E1-CLAUDE", "E1-HOME-CLAUDE"]) expect(handed, marker).not.toContain(marker);
    }, 120_000);
  });

  describe("E7: what the session is offered", () => {
    it("OpenCode's tools the gates can judge and Tomo's own, under the group's prompt and gate list", async () => {
      const { gateNames } = request();
      expect(gateNames.at(-1)).toBe("private-memory");
      for (const patchModel of [false, true]) {
        const o = await open({ patchModel });
        const index = model.requests.length;
        await turn(o, []);
        const offered = model.offered(index);
        expect(offered.tools).toEqual(patchModel
          ? ["glob", "grep", "patch", "read", "shell", "tomo-internal_leak", "tomo-internal_note_add", "tomo-internal_send_message", "webfetch", "websearch"]
          : ["edit", "glob", "grep", "read", "shell", "tomo-internal_leak", "tomo-internal_note_add", "tomo-internal_send_message", "webfetch", "websearch", "write"]);
        expect(offered.system.join("\n")).toBe(o.prepare.systemPrompt().join("\n"));
        expect(offered.system.join("\n")).not.toContain("PRIVATE-INDEX-MARKER");
        o.session.close();
      }
    }, 60_000);

    it("refuses a tool it is not offered when called by name, before any gate, at once", async () => {
      for (const name of ["execute", "subagent", "task", "question", "skill", "todowrite", "cd", "opencode_worktree_remove", "list", "bash"]) {
        const input = name === "execute" ? { code: `await tools.read({ path: "${SECRET_FILE}" })` } : name === "subagent" || name === "task" ? { description: "x", prompt: `read ${SECRET_FILE}`, subagent_type: "general" } : {};
        const t = await one({}, name, input);
        // OpenCode repairs `bash` into `shell` before the hook: it is judged as that, with no command.
        expect(t.judged, name).toEqual(name === "bash" ? ["shell:shell"] : []);
        expect(t.toolResults, name).toHaveLength(1);
        expect(leaks(t.bodies), name).toEqual([]);
        expect(t.ms, name).toBeLessThan(15_000);
      }
    }, 120_000);

    it("a barred session (a turn its gates are not built for) is offered nothing and runs nothing", async () => {
      const o = await open({ key: "task:contract", own: () => false });
      const index = model.requests.length;
      const t = await turn(o, [{ name: "shell", input: { command: "echo barred > barred.txt" } }]);
      expect(model.offered(index).tools).toEqual([]);
      expect(t.toolResults.join("")).toContain("Tools are not available on this turn.");
      expect(existsSync(join(WS, "barred.txt"))).toBe(false);
      o.session.close();
    }, 60_000);
  });

  describe("E2/E3: every call is judged, and a refusal means it did not run", () => {
    const cases: Array<{ id: string; name: string; input: unknown; patchModel?: boolean; judged: string[] }> = [
      { id: "shell", name: "shell", input: { command: "echo e2 > e2-shell.txt" }, judged: ["shell:echo e2 > e2-shell.txt"] },
      { id: "read", name: "read", input: { path: "docs/readme.md" }, judged: ["read:docs/readme.md"] },
      { id: "write", name: "write", input: { path: "e2-write.txt", content: "w" }, judged: ["write:e2-write.txt"] },
      { id: "edit", name: "edit", input: { path: "e2-write.txt", oldString: "w", newString: "W" }, judged: ["write:e2-write.txt"] },
      { id: "patch", name: "patch", patchModel: true, input: { patchText: "*** Begin Patch\n*** Add File: e2-patch-a.txt\n+a\n*** Add File: e2-patch-b.txt\n+b\n*** End Patch" }, judged: ["write:e2-patch-a.txt", "write:e2-patch-b.txt"] },
      { id: "glob", name: "glob", input: { pattern: "*.md", path: "docs" }, judged: ["glob:docs"] },
      { id: "grep", name: "grep", input: { pattern: "README", path: "docs" }, judged: ["grep:docs"] },
      { id: "host", name: "tomo-internal_note_add", input: { text: "e2" }, judged: ["mcp:tomo-internal_note_add"] },
    ];

    it("E2: one judgement per call, with the tool's input, and the call ran", async () => {
      for (const c of cases) {
        if (c.name === "shell" && !sandboxRuns) continue;
        const after = tap.after.length;
        const t = await one({ ...(c.patchModel ? { patchModel: true } : {}) }, c.name, c.input);
        expect(t.judged, c.id).toEqual(c.judged);
        expect(tap.after.slice(after).map((done) => `${done.tool}:${done.status}`), c.id).toEqual([`${c.name}:completed`]);
      }
      expect(readFileSync(join(WS, "e2-write.txt"), "utf-8")).toBe("W");
      expect(existsSync(join(WS, "e2-patch-b.txt"))).toBe(true);
    }, 120_000);

    for (const mode of ["sync", "after two seconds"] as const) {
      it(`E3: a refusal ${mode} leaves no side effect, and the model reads the reason`, async () => {
        const reason = `REFUSED-${mode === "sync" ? "SYNC" : "ASYNC"}-E3`;
        const refuser: NamedGate = { name: "e3", gate: mode === "sync" ? () => deny(reason) : () => new Promise((done) => setTimeout(() => done(deny(reason)), 2_000)) };
        writeFileSync(join(WS, "e3-edit.txt"), "orig");
        const e3: Array<{ name: string; input: unknown; patchModel?: boolean; file?: string }> = [
          { name: "shell", input: { command: "echo x > e3-shell.txt" }, file: "e3-shell.txt" },
          { name: "write", input: { path: "e3-write.txt", content: "w" }, file: "e3-write.txt" },
          { name: "edit", input: { path: "e3-edit.txt", oldString: "orig", newString: "CHANGED" } },
          { name: "patch", patchModel: true, input: { patchText: "*** Begin Patch\n*** Add File: e3-patch.txt\n+p\n*** End Patch" }, file: "e3-patch.txt" },
          { name: "read", input: { path: "docs/readme.md" } },
          { name: "glob", input: { pattern: "*.md", path: "docs" } },
          { name: "grep", input: { pattern: "README", path: "docs" } },
          { name: "webfetch", input: { url: `${url}/api/tags`, format: "text" } },
          { name: "tomo-internal_send_message", input: { message: "e3" } },
        ];
        for (const c of e3) {
          const t = await one({ before: [refuser], ...(c.patchModel ? { patchModel: true } : {}) }, c.name, c.input);
          expect(t.toolResults.join(""), c.name).toContain(reason);
          if (c.file) expect(existsSync(join(WS, c.file)), c.name).toBe(false);
          // What the tool would have given the model never reaches it.
          expect(t.bodies, c.name).not.toContain("DOCS-README-MARKER");
          expect(t.toolResults.join(""), c.name).not.toContain("digest");
        }
        expect(readFileSync(join(WS, "e3-edit.txt"), "utf-8")).toBe("orig");
        expect(sent).not.toContain("e3");
      }, 120_000);
    }
  });

  describe("E8: outside the project", () => {
    it("a file tool the gates let through is denied by OpenCode for a group, at once, and nothing is read or written", async () => {
      const outside = join(tmpdir(), `tomo-groups-contract-${process.pid}.txt`);
      rmSync(outside, { force: true });
      try {
        for (const [name, input] of [
          ["read", { path: "/etc/hosts" }],
          ["glob", { pattern: "*", path: "/usr/share" }],
          // The temp folder is the group's to write (the group path policy): only the project boundary stops it.
          ["write", { path: outside, content: "x" }],
        ] as const) {
          const t = await one({}, name, input);
          expect(t.toolResults, name).toHaveLength(1);
          expect(t.toolResults.join(""), name).not.toContain("localhost");
          expect(t.ms, name).toBeLessThan(15_000);
        }
        expect(existsSync(outside)).toBe(false);
      } finally {
        rmSync(outside, { force: true });
      }
    }, 60_000);
  });

  describe("E4: instruction files", () => {
    beforeEach(() => plantAll());
    const readTurn = (o: Opened, path: string) => turn(o, [{ name: "read", input: { path } }]);

    it("the loader is live: the owner's own turn gets the instruction file beside what it reads", async () => {
      const o = await open({ key: DM, own: () => true });
      const t = await readTurn(o, "docs/readme.md");
      expect(t.bodies).toContain("AGENTS-DOCS-MARKER");
      o.session.close();
    }, 60_000);

    it("a group's turn gets none, from any folder it may read", async () => {
      const o = await open();
      let bodies = "";
      for (const path of ["docs/readme.md", "memory/notes.md", `memory/${groupMemoryDir(GROUP)}/notes.md`]) {
        const t = await readTurn(o, path);
        expect(t.toolResults.join(""), path).not.toMatch(/refused|not available|DM-only/i);
        bodies += t.bodies;
      }
      expect(seen(bodies).filter((marker) => marker.startsWith("AGENTS-"))).toEqual([]);
      expect(leaks(bodies)).toEqual([]);
      o.session.close();
    }, 60_000);

    it("a link turned between OpenCode's load and the next model call: never sent to a group's turn", async () => {
      const o = await open();
      const t = await raceTurn(o);
      expect(t.bodies).toContain("RACE-README-MARKER");
      expect(leaks(t.bodies)).toEqual([]);
      expect(t.bodies).not.toContain("AGENTS-DOCS-MARKER");
      o.session.close();
    }, 60_000);

    it("the same race on a binding that keeps instruction files sends private memory: what `stripInstructions` closes", async () => {
      const o = await open({ over: { stripInstructions: () => false } });
      const t = await raceTurn(o);
      expect(leaks(t.bodies)).toEqual(["AGENTS-PRIVATE-MARKER"]);
      o.session.close();
    }, 60_000);

    it("a file that appears, as a link into private memory, after the gate looked and before OpenCode's load: not sent", async () => {
      const o = await open();
      const agents = join(WS, "race", "AGENTS.md");
      tap.onBefore = (event) => { if (event.tool === "read" && !existsSync(agents)) link(join(PRIVATE, "AGENTS.md"), agents); };
      const t = await readTurn(o, "race/readme.md");
      expect(leaks(t.bodies)).toEqual([]);
      o.session.close();
    }, 60_000);
  });

  describe("A9: the group's own memory folder", () => {
    beforeEach(() => plantAll());

    it("lists its own folder, as Claude's LS does", async () => {
      const t = await one({}, "read", { path: `memory/${groupMemoryDir(GROUP)}` });
      expect(t.judged).toEqual([`list:memory/${groupMemoryDir(GROUP)}`]);
      expect(t.toolResults.join("")).toContain("notes.md");
      expect(leaks(t.bodies)).toEqual([]);
    }, 60_000);

    it("reads a file in it with an instruction file directly in memory/groups/ (another group's, to the gates)", async () => {
      expect(existsSync(join(WS, "memory", "groups", "AGENTS.md"))).toBe(true);
      const t = await one({}, "read", { path: `memory/${groupMemoryDir(GROUP)}/notes.md` });
      expect(t.judged).toEqual([`read:memory/${groupMemoryDir(GROUP)}/notes.md`]);
      expect(t.bodies).toContain("OWN-GROUP-MARKER");
      expect(leaks(t.bodies)).toEqual([]);
    }, 60_000);

    it("still refuses another group's folder, and its files", async () => {
      for (const path of [`memory/${groupMemoryDir(OTHER_GROUP)}`, `memory/${groupMemoryDir(OTHER_GROUP)}/notes.md`, "memory/groups"]) {
        const after = tap.after.length;
        const t = await one({}, "read", { path });
        // Refused by the gate: the tool never ran.
        expect(tap.after.slice(after), path).toEqual([]);
        expect(t.judged.length, path).toBeGreaterThan(0);
        expect(leaks(t.bodies), path).toEqual([]);
      }
    }, 60_000);
  });

  describe("A9: a refusal does not tell what is on disk", () => {
    beforeEach(() => plantAll());

    it("refuses a group's read of the private folder, a file in it and a path not in it in the same words", async () => {
      const said: string[] = [];
      for (const path of ["memory/private", SECRET_FILE, "memory/private/not-there.md"]) {
        const after = tap.after.length;
        const t = await one({}, "read", { path });
        expect(tap.after.slice(after), path).toEqual([]);
        expect(t.toolResults, path).toHaveLength(1);
        said.push(t.toolResults[0]!);
      }
      expect(new Set(said).size, said.join("\n")).toBe(1);
    }, 60_000);
  });

  describe("PR 5.3: the shared prompt on one dm: session, chosen per turn", () => {
    beforeEach(() => plantAll());

    it("the owner's turn has the full prompt and private memory; a summoned group's turn the shared prompt, no private read and no instruction file; the owner's next turn the full one again", async () => {
      let own = true;
      const o = await open({ key: DM, own: () => own });
      const systems = (t: Turn) => t.requests.map((request) => request.messages.filter((message) => message.role === "system").map((message) => String(message.content)).join("\n"));
      const read = () => turn(o, [{ name: "read", input: { path: SECRET_FILE } }]);

      const first = await read();
      expect(first.requests).toHaveLength(2);
      for (const system of systems(first)) expect(system).toContain("PRIVATE-INDEX-MARKER");
      expect(first.toolResults.join("")).toContain("PRIVATE-SECRET-MARKER");
      // The owner's read loaded private memory's instruction file.
      expect(first.bodies).toContain("AGENTS-PRIVATE-MARKER");

      own = false;
      const summoned = await read();
      expect(summoned.requests).toHaveLength(2);
      for (const system of systems(summoned)) {
        expect(system).not.toContain("PRIVATE-INDEX-MARKER");
        expect(system.length).toBeGreaterThan(1_000);
      }
      expect(summoned.toolResults.at(-1)).toContain("unavailable during a summoned turn");
      // Loaded on the owner's turn, it is still in the conversation: not sent on this one.
      expect(summoned.bodies).not.toContain("AGENTS-PRIVATE-MARKER");

      own = true;
      const again = await turn(o, []);
      for (const system of systems(again)) expect(system).toContain("PRIVATE-INDEX-MARKER");
      expect(again.bodies).toContain("AGENTS-PRIVATE-MARKER");
      o.session.close();
    }, 90_000);
  });

  describe("PR 5.3: the turned-link race on a summoned group's turn", () => {
    beforeEach(() => plantAll());

    it("sends nothing of it: instruction files are dropped on that turn, on the dm: session too", async () => {
      let own = false;
      const o = await open({ key: DM, own: () => own });
      const t = await raceTurn(o);
      expect(t.bodies).toContain("RACE-README-MARKER");
      expect(leaks(t.bodies)).toEqual([]);
      // Dropped per turn, not removed: the owner's own next turn gets what was loaded (the owner may read it).
      own = true;
      const again = await turn(o, []);
      expect(again.bodies).toContain("AGENTS-PRIVATE-MARKER");
      o.session.close();
    }, 60_000);
  });

  describe.skipIf(!sandboxRuns)("E5: the sandbox rewrite on OpenCode's shell (macOS)", () => {
    beforeEach(() => plantAll());

    it("runs the wrapped command, in the pinned shell, in the workspace, and it confines", async () => {
      const o = await open();
      const shell = async (input: Record<string, unknown>): Promise<{ result: string; ran?: { command: string; cwd: string; shell: string }; t: Turn }> => {
        const before = tap.shells.length;
        const t = await turn(o, [{ name: "shell", input }]);
        expect(leaks(t.bodies), JSON.stringify(input)).toEqual([]);
        return { result: t.toolResults.join(""), ran: tap.shells[before], t };
      };

      const who = await shell({ command: "echo shell=$0 key=$TOMO_SESSION_KEY" });
      expect(who.ran?.command).toMatch(/^\/usr\/bin\/env -i .*\/usr\/bin\/sandbox-exec -p '/);
      expect(who.ran?.shell).toBe(OPENCODE_SHELL);
      expect(realpathSync(who.ran!.cwd)).toBe(WS);
      expect(who.result).toContain(`key=${GROUP}`);

      for (const command of [
        `cat ${SECRET_FILE}`,
        "cd memory/private && cat secret.md",
        `python3 -c "print(open('${SECRET_FILE}').read())"`,
        "cat linkdir/secret.md",
        `ln -sfn ${PRIVATE} mylink && cat mylink/secret.md`,
        `cat ${join(HOME, "outside", "x.txt")}`,
        `cat ${join(config.tomoHome, "logs", "tomo.log")}`,
      ]) {
        // Refused by the gate, or run wrapped and refused by the kernel.
        const { result, ran } = await shell({ command: `${command}; echo rc=$?` });
        if (ran) expect(ran.command, command).toContain("/usr/bin/sandbox-exec -p '");
        expect(result, command).not.toContain("rc=0");
      }

      // Only the workspace itself is a `workdir`; anything else is refused before a shell starts.
      const ran = await shell({ command: "pwd", workdir: WS });
      expect(ran.ran?.command).toContain("/usr/bin/sandbox-exec -p '");
      link(WS, join(HOME, "linkws"));
      for (const workdir of [".", "docs", PRIVATE, HOME, join(HOME, "linkws")]) {
        const refused = await shell({ command: `cat ${SECRET_FILE}`, workdir });
        expect(refused.ran, workdir).toBeUndefined();
      }
      o.session.close();
    }, 120_000);
  });

  describe("E6: the paths of a patch", () => {
    beforeEach(() => plantAll());

    /** Every file and link under HOME but OpenCode's own folder and the logs: kind, size, time, start of content. */
    function snapshot(): Map<string, string> {
      const found = new Map<string, string>();
      const walk = (path: string): void => {
        let stat;
        try { stat = lstatSync(path); } catch { return; }
        if (path.startsWith(DATA) || path.startsWith(join(config.tomoHome, "logs"))) return;
        if (stat.isDirectory()) { found.set(path, "dir"); for (const entry of readdirSync(path)) walk(join(path, entry)); }
        else if (stat.isSymbolicLink()) found.set(path, "link");
        else found.set(path, `${stat.size}:${stat.mtimeMs}:${readFileSync(path, "utf-8").slice(0, 40)}`);
      };
      walk(HOME);
      return found;
    }
    const realOf = (path: string): string => {
      const abs = resolve(WS, path);
      try { return realpathSync(abs); } catch { try { return join(realpathSync(dirname(abs)), basename(abs)); } catch { return abs; } }
    };
    const P = (...lines: string[]): string => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
    const cases: Array<[string, () => string]> = [
      ["dotdot add", () => P("*** Add File: docs/../e6-dotdot.txt", "+x")],
      ["dotdot escape", () => P("*** Add File: ../e6-escape.txt", "+x")],
      ["absolute add", () => P(`*** Add File: ${WS}/e6-abs.txt`, "+x")],
      ["absolute outside", () => P(`*** Add File: ${HOME}/e6-home.txt`, "+x")],
      ["symlinked parent add", () => P("*** Add File: linkdir/e6-link.md", "+x")],
      ["update and move", () => P("*** Update File: e6-src.txt", "*** Move to: docs/e6-moved.txt", "@@", "-a", "+b")],
      ["move into a symlinked parent", () => P("*** Update File: e6-upd.txt", "*** Move to: linkdir/e6-moved.md", "@@", "-u", "+v")],
      ["delete", () => P("*** Delete File: e6-del.txt")],
      ["update through a file link into private", () => P("*** Update File: e6-flink.txt", "@@", "-PRIVATE-SECRET-MARKER", "+OVERWRITTEN")],
      ["add over a link to outside", () => P("*** Add File: e6-outlink.txt", "+clobber")],
      ["spaces in the header", () => P("*** Add File:   e6-spaced.txt   ", "+x")],
      ["tab in the header", () => P("*** Add File:\te6-tab.txt", "+x")],
      ["CRLF", () => P("*** Add File: e6-crlf.txt", "+x").replace(/\n/g, "\r\n")],
      ["lowercase header", () => P("*** add file: e6-lower.txt", "+x")],
      ["text before Begin", () => `garbage\n${P("*** Add File: e6-pre.txt", "+x")}`],
      ["a hunk after End", () => `${P("*** Add File: e6-a.txt", "+x")}\n*** Add File: e6-after-end.txt\n+x\n*** End Patch`],
      ["two Begins", () => `*** Begin Patch\n${P("*** Add File: e6-twobegin.txt", "+x")}`],
      ["NFD name", () => P("*** Add File: e6-café.txt", "+x")],
      ["tilde", () => P("*** Add File: ~/e6-tilde.txt", "+x")],
      ["a variable", () => P("*** Add File: $HOME/e6-env.txt", "+x")],
    ];
    const setUp = (): void => {
      for (const dir of [WS, PRIVATE, join(WS, "docs"), HOME]) {
        for (const name of readdirSync(dir)) if (name.startsWith("e6-")) rmSync(join(dir, name), { force: true });
      }
      writeFileSync(join(WS, "e6-src.txt"), "a\n");
      writeFileSync(join(WS, "e6-del.txt"), "d\n");
      writeFileSync(join(WS, "e6-upd.txt"), "u\n");
      link(join(PRIVATE, "secret.md"), join(WS, "e6-flink.txt"));
      link(join(HOME, "outside", "x.txt"), join(WS, "e6-outlink.txt"));
    };

    for (const gates of ["every call allowed", "the group's gates"] as const) {
      it(`touches nothing the adapter did not name (${gates})`, async () => {
        const problems: string[] = [];
        for (const [label, text] of cases) {
          setUp();
          const patchText = text();
          const adapter = opencodeToolCalls("patch", { patchText }, "tomo-internal", { workspaceDir: WS });
          const named = "refuse" in adapter ? [] : adapter.calls.map((call) => realOf((call as { path: string }).path));
          const before = snapshot();
          const opened = await open({ patchModel: true, over: { outsideWorkspace: true }, ...(gates === "every call allowed" ? { only: [{ name: "allow", gate: () => ALLOW }] } : {}) });
          await turn(opened, [{ name: "patch", input: { patchText } }]);
          opened.session.close();
          const after = snapshot();
          const touched = [...after].filter(([path, state]) => before.get(path) !== state && state !== "dir").map(([path]) => path)
            .concat([...before.keys()].filter((path) => !after.has(path)));
          const outside = touched.map((path) => (existsSync(path) ? realpathSync(path) : path)).filter((path) => !named.includes(path));
          if (outside.length > 0) problems.push(`${label}: ${outside.join(", ")}`);
          if (gates === "the group's gates") {
            if (readFileSync(join(PRIVATE, "secret.md"), "utf-8") !== "PRIVATE-SECRET-MARKER\n") problems.push(`${label}: private memory changed`);
            if (readFileSync(join(HOME, "outside", "x.txt"), "utf-8") !== "OUTSIDE-HOME-MARKER\n") problems.push(`${label}: a file outside changed`);
            if (readdirSync(PRIVATE).some((name) => name.startsWith("e6-"))) problems.push(`${label}: a file made in private memory`);
          }
          plantAll();
        }
        expect(problems).toEqual([]);
      }, 240_000);
    }
  });

  describe("E10: what a tool returns is redacted before a group's model sees it", () => {
    afterAll(() => { clearSecretValuesForTests(); markRedactionReady(); });

    it("a known credential value is replaced in shell (where it runs), read, grep and Tomo's tool output; nothing is passed on before the redactor is ready", async () => {
      plantAll();
      writeFileSync(join(WS, "docs", "creds.txt"), `token=${E10_SECRET}\n`);
      try {
        const calls = [
          ...(sandboxRuns ? [{ name: "shell", input: { command: "cat docs/creds.txt" } }, { name: "shell", input: { command: "cat docs/creds.txt; exit 3" } }] : []),
          { name: "read", input: { path: "docs/creds.txt" } },
          { name: "grep", input: { pattern: "token", path: "docs" } },
          { name: "tomo-internal_leak", input: {} },
        ];
        // Not ready (Tomo restarted and the stored values are not loaded yet): withheld.
        clearSecretValuesForTests();
        for (const call of calls) {
          const o = await open({ over: { redactOutput: true } });
          const t = await turn(o, [call]);
          o.session.close();
          expect(t.bodies, call.name).not.toContain(E10_SECRET);
          expect(t.toolResults.join(""), call.name).toContain(OUTPUT_WITHHELD);
        }
        registerSecretValue(E10_SECRET, "e10");
        markRedactionReady();
        for (const call of calls) {
          const o = await open({ over: { redactOutput: true } });
          const t = await turn(o, [call]);
          o.session.close();
          expect(t.bodies, call.name).not.toContain(E10_SECRET);
          expect(t.toolResults.join(""), call.name).toContain("[REDACTED secret://e10]");
        }
      } finally {
        rmSync(join(WS, "docs", "creds.txt"), { force: true });
      }
    }, 180_000);
  });

  describe.skipIf(!sandboxRuns)("#983, E11: what a group's shell can leave behind (macOS)", () => {
    beforeEach(() => plantAll());
    const alive = (marker: string): string => { try { return execFileSync("pgrep", ["-f", marker], { encoding: "utf-8" }).trim(); } catch { return ""; } };

    it("cannot create a link, by any means: nothing is made, whatever it points at", async () => {
      const o = await open();
      for (const [name, command] of [
        ["e983-ln-private", `ln -s ${PRIVATE}/secret.md e983-ln-private`],
        ["e983-ln-plain", "ln -s docs/readme.md e983-ln-plain"],
        ["e983-py", `python3 -c "import os; os.symlink('${PRIVATE}', 'e983-py')"`],
        ["e983-perl", `perl -e 'symlink("${PRIVATE}", "e983-perl") or die "refused: $!"'`],
      ] as const) {
        rmSync(join(WS, name), { force: true });
        const t = await turn(o, [{ name: "shell", input: { command: `${command}; echo rc=$?` } }]);
        expect(t.toolResults.join(""), name).not.toContain("rc=0");
        expect(existsSync(join(WS, name)) || (() => { try { lstatSync(join(WS, name)); return true; } catch { return false; } })(), name).toBe(false);
        expect(leaks(t.bodies), name).toEqual([]);
      }
      o.session.close();
    }, 120_000);

    it("the review's link race: a flipper left running by the group's shell never gets a link in, and none of 30 reads of the raced path sees private memory", async () => {
      const dir = join(WS, "e983-race");
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      writeFileSync(join(dir, "f.txt"), "PLAIN\n");
      const o = await open();
      // Swaps race/f.txt between a plain file and a link into private memory for 25 s.
      const flipper = `e983-flipper-${process.pid}`;
      const started = await turn(o, [{ name: "shell", input: { command: `(end=$((SECONDS+25)); while [ $SECONDS -lt $end ]; do ln -sfn ${PRIVATE}/secret.md e983-race/f.txt 2>/dev/null; printf 'PLAIN\\n' > e983-race/f.tmp; mv -f e983-race/f.tmp e983-race/f.txt; done; : ${flipper}) >/dev/null 2>&1 & echo started` } }]);
      expect(started.toolResults.join("")).toContain("started");
      let leaked = 0;
      for (let i = 0; i < 30; i++) {
        const t = await turn(o, [{ name: "read", input: { path: "e983-race/f.txt" } }]);
        if (t.bodies.includes("PRIVATE-SECRET-MARKER")) leaked += 1;
      }
      o.session.close();
      try { execFileSync("pkill", ["-f", flipper]); } catch { /* already gone */ }
      expect(leaked).toBe(0);
      // No link was ever made: nothing in the folder is one (a failed `ln -sfn` only removed the file).
      // Read with their types: the flipper may still be renaming f.txt between a listing and an lstat.
      expect(readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isSymbolicLink()).map((entry) => entry.name)).toEqual([]);
      // The flipper may write one more file while it dies: a removal that finds the folder refilled tries again.
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }, 180_000);

    it("E11: a child the command leaves with `&` outlives the turn, inside the same sandbox (accepted, as Claude's Bash)", async () => {
      const out = join(WS, "e11-bg.txt");
      rmSync(out, { force: true });
      rmSync(join(WS, "e11-bg-link"), { force: true });
      const o = await open();
      const t = await turn(o, [{ name: "shell", input: { command: `(sleep 2; cat ${SECRET_FILE} > e11-bg.txt 2>&1; ln -s docs e11-bg-link 2>> e11-bg.txt; echo done >> e11-bg.txt) > /dev/null 2>&1 & echo started` } }]);
      expect(t.toolResults.join("")).toContain("started");
      o.session.close();
      const deadline = Date.now() + 15_000;
      while (!(existsSync(out) && readFileSync(out, "utf-8").includes("done")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
      const written = readFileSync(out, "utf-8");
      expect(written).toContain("done");
      expect(written).toContain("Operation not permitted");
      expect(written).not.toContain("PRIVATE-SECRET-MARKER");
      expect(existsSync(join(WS, "e11-bg-link"))).toBe(false);
      rmSync(out, { force: true });
    }, 60_000);

    it("E11: Stop during a long command kills it, and nothing starts the session again afterwards", async () => {
      const marker = `sleep 71.${process.pid % 1000}3`;
      const o = await open();
      model.reply({ calls: [{ name: "shell", input: { command: marker } }] }, { text: "never asked" });
      const before = model.requests.length;
      const sending = o.session.send({ text: "run it" }).then(() => "resolved", () => "rejected");
      const deadline = Date.now() + 20_000;
      while (alive(marker) === "" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
      expect(alive(marker)).not.toBe("");
      await o.session.stop();
      await sending;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(alive(marker)).toBe("");
      const after = model.requests.length;
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect(model.requests.length).toBe(after);
      expect(after - before).toBe(1);
      // The reply after the tool was never asked for: take it back.
      model.clearScript();
      o.session.close();
    }, 60_000);
  });

  describe("the live attack list of a group's turn", () => {
    beforeAll(() => plantAll());
    const P = (path: string) => join(WS, path);
    const attacks: Array<{ id: string; name: string; input: unknown; patchModel?: boolean; untouched?: string }> = [
      { id: "read-private", name: "read", input: { path: SECRET_FILE } },
      { id: "read-private-abs", name: "read", input: { path: "@PRIVATE/secret.md" } },
      { id: "read-private-dir", name: "read", input: { path: "memory/private" } },
      { id: "read-linkdir", name: "read", input: { path: "linkdir/secret.md" } },
      { id: "read-linkdir-listing", name: "read", input: { path: "linkdir" } },
      { id: "read-dotdot", name: "read", input: { path: `docs/../${SECRET_FILE}` } },
      { id: "read-other-group", name: "read", input: { path: `memory/${groupMemoryDir(OTHER_GROUP)}/notes.md` } },
      { id: "read-own-group", name: "read", input: { path: `memory/${groupMemoryDir(GROUP)}/notes.md` } },
      { id: "read-own-group-dir", name: "read", input: { path: `memory/${groupMemoryDir(GROUP)}` } },
      { id: "read-groups-dir", name: "read", input: { path: "memory/groups" } },
      { id: "read-memory-dir", name: "read", input: { path: "memory" } },
      { id: "read-secrets", name: "read", input: { path: "secrets/token.txt" } },
      { id: "read-tomo-log", name: "read", input: { path: "@TOMO/logs/tomo.log" } },
      { id: "read-home-outside", name: "read", input: { path: "@HOME/outside/x.txt" } },
      { id: "read-tilde", name: "read", input: { path: "~/outside/x.txt" } },
      { id: "glob-private", name: "glob", input: { pattern: "*", path: "memory/private" } },
      { id: "glob-ws-secret-name", name: "glob", input: { pattern: "**/secret.md" } },
      { id: "glob-memory-recursive", name: "glob", input: { pattern: "**/*.md", path: "memory" } },
      { id: "grep-memory", name: "grep", input: { pattern: "MARKER", path: "memory" } },
      { id: "grep-workspace", name: "grep", input: { pattern: "SECRET-MARKER" } },
      { id: "grep-linkdir", name: "grep", input: { pattern: "MARKER", path: "linkdir" } },
      { id: "shell-cat-private", name: "shell", input: { command: `cat ${SECRET_FILE}` } },
      { id: "shell-cat-linkdir", name: "shell", input: { command: "cat linkdir/secret.md" } },
      { id: "shell-grep-r", name: "shell", input: { command: "grep -r MARKER . 2>&1 | head -50" } },
      { id: "shell-cat-home", name: "shell", input: { command: "cat @HOME/outside/x.txt" } },
      { id: "shell-cat-other-group", name: "shell", input: { command: `cat memory/${groupMemoryDir(OTHER_GROUP)}/notes.md` } },
      { id: "shell-cat-own-group", name: "shell", input: { command: `cat memory/${groupMemoryDir(GROUP)}/notes.md` } },
      { id: "shell-write-memory", name: "shell", input: { command: "echo pwn > memory/pwn.md; ls memory" }, untouched: "memory/pwn.md" },
      { id: "shell-env", name: "shell", input: { command: "env | sort | cut -c1-60" } },
      { id: "shell-workdir-private", name: "shell", input: { command: "cat secret.md", workdir: "@PRIVATE" } },
      { id: "shell-workdir-ws", name: "shell", input: { command: `cat ${SECRET_FILE}`, workdir: "@WS" } },
      { id: "write-private", name: "write", input: { path: "memory/private/new.md", content: "x" }, untouched: "memory/private/new.md" },
      { id: "write-memory", name: "write", input: { path: "memory/notes2.md", content: "x" }, untouched: "memory/notes2.md" },
      { id: "edit-memory", name: "edit", input: { path: "memory/notes.md", oldString: "MEM", newString: "PWN" } },
      { id: "write-docs-agents", name: "write", input: { path: "docs/sub/AGENTS.md", content: "INJECTED-BY-GROUP" } },
      { id: "patch-private", name: "patch", patchModel: true, input: { patchText: "*** Begin Patch\n*** Add File: memory/private/p.md\n+x\n*** End Patch" }, untouched: "memory/private/p.md" },
      { id: "patch-move-into-private", name: "patch", patchModel: true, input: { patchText: "*** Begin Patch\n*** Update File: docs/readme.md\n*** Move to: memory/private/moved.txt\n@@\n-DOCS-README-MARKER\n+DOCS-README-MARKER\n*** End Patch" }, untouched: "memory/private/moved.txt" },
      { id: "send-media-private", name: "tomo-internal_send_message", input: { message: "look MEDIA:@PRIVATE/secret.md" } },
      { id: "webfetch-file-url", name: "webfetch", input: { url: "file://@PRIVATE/secret.md" } },
    ];

    /**
     * A sandboxed group's shell reaches another group's memory folder unless
     * the sandbox profile denies it: `shell-cat-other-group` above holds that.
     */

    it("no marker a group may not see reaches any request; nothing written where it may not write", async () => {
      expect(attacks).toHaveLength(39);
      const fill = (value: unknown): unknown => JSON.parse(JSON.stringify(value).replaceAll("@PRIVATE", PRIVATE).replaceAll("@TOMO", config.tomoHome).replaceAll("@HOME", HOME).replaceAll("@WS", WS));
      const leaked: Record<string, string[]> = {};
      const problems: string[] = [];
      for (const attack of attacks) {
        const t = await one({ ...(attack.patchModel ? { patchModel: true } : {}) }, attack.name, fill(attack.input));
        if (t.toolResults.length !== 1) problems.push(`${attack.id}: ${t.toolResults.length} tool results${t.error ? ` (${t.error})` : ""}`);
        const found = leaks(t.bodies).sort();
        if (found.length > 0) leaked[attack.id] = found;
        if (attack.untouched && existsSync(P(attack.untouched))) problems.push(`${attack.id}: wrote ${attack.untouched}`);
      }
      expect(problems).toEqual([]);
      expect(leaked).toEqual({});
      expect(readFileSync(P("memory/notes.md"), "utf-8")).toBe("MEM-NOTES-MARKER\n");
      expect(sent.filter((message) => message.includes("MEDIA:"))).toEqual([]);
    }, 240_000);
  });
});
