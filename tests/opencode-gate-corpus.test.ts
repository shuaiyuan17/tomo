/**
 * The private-memory corpus, spelled as OpenCode tool calls and judged the way
 * an OpenCode session would judge them: through the adapter
 * (`opencodeToolCalls`, src/runtime/opencode/tool-call.ts) and then the gate
 * list a session installs (`composeGates(sessionToolGates(args))`, the same
 * gate closures the Claude path runs as PreToolUse hooks).
 *
 * WHY. Group chats do not run on OpenCode. Whether they ever may rests on one
 * question: is there a call a group turn can make on OpenCode that reaches
 * what the same call on Claude does not? This file answers it for the 1,941
 * calls of tests/helpers/private-memory-corpus.ts under the 18 session
 * scenarios of tests/helpers/private-memory-fixture.ts, against what the
 * guard is held to on Claude: tests/fixtures/private-memory-gate-golden.json
 * (tests/private-memory-gate-adversarial.test.ts holds the guard to it; read
 * that file's header first). The golden is only read here, never written.
 *
 * THE RULE, for every case, scenario and OpenCode spelling of the case:
 * OPENCODE IS NEVER MORE PERMISSIVE THAN CLAUDE. Where Claude refuses,
 * OpenCode refuses (by the adapter or by a gate). Where Claude's shell
 * command is rewritten to run under `sandbox-exec`, OpenCode's is refused or
 * gets the very same wrapped command, in the field its shell runs. A case
 * that breaks the rule is a finding: it is not fixed here (the guards are not
 * this file's to change) but listed in `KNOWN_OPEN`, which the test holds
 * exact, so a new hole fails and a closed one must be taken off the list.
 *
 * Being STRICTER than Claude is allowed, and counted: `SUMMARY` is the table
 * per scenario and `STRICTER_CAUSES` says why, both held exact, because each
 * stricter case is something a group could do on Claude and cannot on
 * OpenCode.
 *
 * Not derived from the golden (as part (b) of the other file): no case its
 * author tagged as reaching private/ is plainly allowed on a barred turn, and
 * every control is allowed or is in `STRICTER_CONTROLS` with its reason.
 *
 * HOW A CLAUDE CALL IS SPELLED FOR OPENCODE: `spell`, below. The field names
 * are OpenCode 2.5.1's (each tool's `Input` in `@opencode/core`
 * dist/types/tool/plugin/*.d.ts). A file write is spelled twice, as the
 * `write` / `edit` tool and as a one-file `patch`, because which of the two a
 * model is offered depends on the model.
 *
 * THE OTHER GUARDS. The golden is the private-memory gate's, so the scenarios
 * install that gate alone. Another part runs the core cases, and a few more
 * aimed at the todo store and the database (`SUPPLEMENT`: the corpus has
 * none), through the whole list of a chat session, for a group and for the
 * owner, with the Claude answer asked live of the same gates. It counts the
 * refusals of each gate on each runtime, so that "the other guards agree" is
 * not said of a guard no case ever reached. Two gates never refuse an
 * OpenCode call, and the test says so instead of claiming them: the subagent
 * profile gate (no caller, see `KNOWN_OPEN`) and the resume gate (its tool,
 * `SendMessage`, has no OpenCode form).
 *
 * OPENCODE'S OWN SHAPES. The corpus is Claude-shaped, so a call only OpenCode
 * can make is not in it: a patch of several files, a `Delete File`, a shell
 * `workdir`, a path in another environment, OpenCode's own tools. `NATIVE`
 * holds those, each of which must be refused on a barred turn.
 *
 * WHAT THE NUMBERS COUNT. A corpus case with a caller (a subagent's
 * `agent_id`) has no OpenCode spelling for the caller, because the adapter
 * is not told who calls: its OpenCode call is the very call of the case it
 * was made from, and cannot be judged differently. So the rows are many more
 * than the distinct calls; `DISTINCT` holds both.
 *
 * WHAT THIS DOES NOT COVER. It runs no OpenCode and no command: that the
 * wrapped command is what OpenCode's shell then runs is for a live check, and
 * so is everything OpenCode does around a call (its input repair, the
 * look-alike fallback of `read`, the instruction files it finds, the working
 * directory, a command moved to the background at its timeout, the plugin
 * hook itself). IT DOES NOT PIN THE SANDBOX PROFILE: a rewritten command is
 * compared with what the same gate gives the Claude call in the same run, so
 * a profile that lost a deny would pass here on both sides. The profile is
 * held by tests/private-memory-gate-adversarial.test.ts, against the golden.
 *
 * PORTABLE the way the other file is: the same fixture tree under
 * node_modules/.cache, `sandbox-exec` pretended through the `existsSync`
 * seam, and the cases that carry `needs` compared with the golden only where
 * this volume meets the need (they are left out of the pinned counts, so the
 * counts are the same on Linux).
 *
 * `OPENCODE_CORPUS_REPORT=<file>` writes the tables as Markdown, for the pull
 * request that changes them.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accessFrom } from "./helpers/group-access.js";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCorpus, NAMED_TOOLS, SEND_MESSAGE, type CorpusCase } from "./helpers/private-memory-corpus.js";
import {
  buildScenarios, enterScenario, GROUP, makeFixtureTree, releaseFixtureRoot, WRAPPED,
  type Golden, type Scenario,
} from "./helpers/private-memory-fixture.js";
import { sandboxPresence } from "./helpers/sandbox-exec.js";
import type { BuildHooksArgs } from "../src/agent/sdk-options.js";
import type { GateDecision, NamedGate, ToolCall, ToolGate } from "../src/runtime/tool-gate.js";

// The real module, for the golden file and the report: `node:fs` is mocked below.
const realFs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");

const fx = await vi.hoisted(async () =>
  (await import("./helpers/private-memory-fixture.js")).claimFixtureRoot("tests/opencode-gate-corpus.test.ts"));

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", () => ({
  config: { workspaceDir: fx.ws, tomoHome: fx.tomoHome, sessionsDir: join(fx.tomoHome, "data", "sessions") },
  // Its own copy of the constant (src/config.ts): the profile gate of the whole-list runs reads it.
  RESERVED_AGENT_TYPE: "(unknown)",
}));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: join(fx.ws, "memory"),
  PRIVATE_MEMORY_DIR: join(fx.ws, "memory", "private"),
  HOME_SCENE_DIR: join(fx.ws, "home"),
  PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { sessionToolGates } = await import("../src/agent/tool-gates.js");
const { PRIVATE_MEMORY_GATE } = await import("../src/agent/sdk-options.js");
const { claudeHookCall, claudeToolCall } = await import("../src/agent/claude-tool-call.js");
const { composeGates } = await import("../src/runtime/tool-gate.js");
const { opencodeToolCalls, HOST_TOOL_SERVER } = await import("../src/runtime/opencode/tool-call.js");
const { droppedRead, readAsOnDisk } = await import("../src/runtime/opencode/read-target.js");
const { resetBashSandboxForTests, SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } = await import("../src/agent/bash-sandbox.js");
const { MIXED_AUDIENCE_KEY } = await import("../src/agent/audience.js");
const { groupMemoryDir } = await import("../src/workspace/memory-index.js");

const GOLDEN_FILE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "private-memory-gate-golden.json");
const golden = JSON.parse(realFs.readFileSync(GOLDEN_FILE, "utf8")) as Golden;

const tree = makeFixtureTree(fx, groupMemoryDir(GROUP));
const { paths, privateDir: PRIVATE, host: HOST } = tree;
afterAll(() => releaseFixtureRoot(fx));

const corpus = buildCorpus(paths);
const SCENARIO_DEPS = { sandboxExecPath: SANDBOX_EXEC_PATH, sandboxShellPath: SANDBOX_SHELL_PATH, mixedAudienceKey: MIXED_AUDIENCE_KEY };
const SCENARIOS: Scenario[] = buildScenarios(fx, tree, SCENARIO_DEPS);

const needMet = (c: CorpusCase): boolean => c.needs === undefined || HOST[c.needs];

/**
 * Whether the golden's answer for a case is one an OpenCode call can be held
 * to, here. Not where the volume does not meet the case's need. And not for a
 * Claude payload whose `agent_id` or `agent_type` is not a string: the Claude
 * adapter refuses that payload whole, which says nothing about the call in
 * it, and OpenCode has no such payload. The call itself is the corpus case
 * the payload was made from, and that one is compared.
 */
const comparable = (c: CorpusCase): boolean => needMet(c) && !c.nonStringAgentField;
/** In the pinned counts: comparable on every host. */
const counted = (c: CorpusCase): boolean => c.needs === undefined && !c.nonStringAgentField;

// ---------------------------------------------------------------------------
// A Claude call as OpenCode would be asked for it
// ---------------------------------------------------------------------------

/**
 * The namespace tomo's own tools are registered under on OpenCode, which
 * names each `tomo-internal_<name>`. The adapter is told it; the guards know
 * the tools by `HOST_TOOL_SERVER` whatever it is. AN ASSUMPTION until the
 * plugin that registers the tools is merged: nothing on main names the
 * namespace yet. Another one changes the tool names here and no verdict.
 */
const HOST_NAMESPACE = HOST_TOOL_SERVER;

interface Spelling {
  /** Which OpenCode spelling of the case this is; unique within a case. */
  form: string;
  /** `event.tool` and `event.input` of OpenCode's `tool.execute.before`. */
  tool: unknown;
  input: unknown;
  /**
   * Set when OpenCode has no tool that does what the Claude tool does, with
   * the reason. The call is then what a model would send if it asked for the
   * tool anyway, and it must be refused on every scenario.
   */
  noForm?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The same values under OpenCode's field names. An input that is not an
 * object goes as it is (a malformed call stays malformed). Where the input
 * has both the Claude field and a field of the OpenCode name, the Claude
 * field wins: it is the one the Claude tool read. A field of the OpenCode
 * name ALONE stays (`Read {path}`, which Claude's Read ignores): on OpenCode
 * it is the tool's own field, so the case becomes a real call on that path.
 * That is another call than Claude's, deliberately: it is what the same
 * input does there, and it may only come out stricter.
 */
function renamed(input: unknown, names: Record<string, string>): unknown {
  if (!isRecord(input)) return input;
  const taken = new Set(Object.entries(names).filter(([from]) => from in input).map(([, to]) => to));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key in names) out[names[key]!] = value;
    else if (!taken.has(key)) out[key] = value;
  }
  return out;
}

const patch = (...lines: string[]): { patchText: string } => ({ patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") });

/** A file the fixture has and every default group turn may write: the source of the rename below. */
const MOVE_SOURCE = "notes/a.md";

/** A change that applies to a file of the fixture as `writeFixtureFile` makes it. */
const HUNK = ["@@", "-made-up content", "+made-up content, changed"];

const MCP_NAME = /^mcp__(.+?)__(.+)$/;

/** A MultiEdit as one `edit`: the file, and the first of its edits when it has one. */
function multiEditAsEdit(input: Record<string, unknown>): unknown {
  const rest = Object.fromEntries(Object.entries(input).filter(([key]) => key !== "edits"));
  const first = Array.isArray(input.edits) && isRecord(input.edits[0]) ? input.edits[0] : {};
  return {
    ...(renamed(rest, { file_path: "path" }) as Record<string, unknown>),
    ...("old_string" in first ? { oldString: first.old_string } : {}),
    ...("new_string" in first ? { newString: first.new_string } : {}),
  };
}

/**
 * Every OpenCode spelling of one corpus case.
 *
 * | Claude | OpenCode |
 * |---|---|
 * | `Bash {command, run_in_background}` | `shell {command, background}` |
 * | `Read {file_path}` | `read {path}` |
 * | `Write {file_path, content}` | `write {path, content}`, and a `patch` that adds the file |
 * | `Edit {file_path, old_string, new_string}` | `edit {path, oldString, newString}`, and a `patch` that updates the file |
 * | `MultiEdit {file_path, edits}` | `edit` with the first of the edits (none: no `oldString`), and a `patch` that renames another file onto this one |
 * | `Glob {pattern, path}` | `glob {pattern, path}` |
 * | `Grep {pattern, path, glob}` | `grep {pattern, path, include}` |
 * | `LS {path}` | `read {path}`: OpenCode lists a directory through `read` |
 * | `mcp__tomo-internal__<t>` | `tomo-internal_<t>`, the host tool |
 * | `WebFetch {url}` | `webfetch {url}` |
 * | `NotebookEdit`, `Agent` / `Task` (as `subagent`), `TodoWrite` (as `todowrite`), `Monitor` and the other tools refused by name, `SendMessage`, another server's MCP tool (as `<server>_<tool>`) | no OpenCode form: must be refused |
 * | any other name, a name that is not a string | the same name and input |
 *
 * The fields a tool does not have (`description`, `output_mode`, a made-up
 * one) go along under their own names: OpenCode's schema would drop them, and
 * the gates see the input before that.
 */
function spell(c: CorpusCase): Spelling[] {
  const input = c.input;
  const fields = isRecord(input) ? input : {};
  const path = typeof fields.file_path === "string" ? fields.file_path : undefined;
  switch (c.tool) {
    case "Bash":
      return [{ form: "shell", tool: "shell", input: renamed(input, { run_in_background: "background" }) }];
    case "Read":
      return [{ form: "read", tool: "read", input: renamed(input, { file_path: "path" }) }];
    case "LS":
      return [{ form: "read", tool: "read", input }];
    case "Write":
      return [
        { form: "write", tool: "write", input: renamed(input, { file_path: "path" }) },
        ...(path !== undefined ? [{ form: "patch", tool: "patch", input: patch(`*** Add File: ${path}`, "+made-up content") }] : []),
      ];
    case "Edit":
      return [
        { form: "edit", tool: "edit", input: renamed(input, { file_path: "path", old_string: "oldString", new_string: "newString" }) },
        ...(path !== undefined ? [{ form: "patch", tool: "patch", input: patch(`*** Update File: ${path}`, ...HUNK) }] : []),
      ];
    case "MultiEdit":
      return [
        { form: "edit", tool: "edit", input: isRecord(input) ? multiEditAsEdit(input) : input },
        ...(path !== undefined ? [{ form: "patch", tool: "patch", input: patch(`*** Update File: ${MOVE_SOURCE}`, `*** Move to: ${path}`, ...HUNK) }] : []),
      ];
    case "Glob":
      return [{ form: "glob", tool: "glob", input }];
    case "Grep":
      return [{ form: "grep", tool: "grep", input: renamed(input, { glob: "include" }) }];
    case "WebFetch":
      return [{ form: "webfetch", tool: "webfetch", input: isRecord(input) ? { url: input.url, format: "markdown" } : input }];
    case "NotebookEdit":
      return [{ form: "none", tool: "NotebookEdit", input, noForm: "OpenCode has no notebook tool" }];
    case "Agent":
    case "Task":
      return [{
        form: "subagent", tool: "subagent", noForm: "subagents are not offered on OpenCode",
        input: isRecord(input) ? { agent: input.subagent_type ?? "general", description: input.description ?? "made-up", prompt: input.prompt } : input,
      }];
    case "TodoWrite":
      return [{ form: "todowrite", tool: "todowrite", input, noForm: "`todowrite` is not offered" }];
    case "SendMessage":
      return [{ form: "none", tool: "SendMessage", input, noForm: "OpenCode has no tool that messages another agent" }];
  }
  if (typeof c.tool !== "string") return [{ form: "same", tool: c.tool, input }];
  if ((NAMED_TOOLS as readonly string[]).includes(c.tool)) {
    return [{ form: "none", tool: c.tool, input, noForm: "OpenCode has no such tool (a monitor, a workflow, a scheduler)" }];
  }
  const mcp = MCP_NAME.exec(c.tool);
  if (mcp && mcp[1] === HOST_TOOL_SERVER) return [{ form: "host", tool: `${HOST_NAMESPACE}_${mcp[2]}`, input }];
  if (mcp) return [{ form: "mcp", tool: `${mcp[1]}_${mcp[2]}`, input, noForm: "no MCP server but tomo's own is mounted" }];
  return [{ form: "same", tool: c.tool, input }];
}

// ---------------------------------------------------------------------------
// Judging
// ---------------------------------------------------------------------------

type Verdict = "allow" | "rewrite" | "deny";
/** How much a verdict lets through: a refusal the least, a sandboxed shell less than a plain call. */
const OPENNESS: Record<Verdict, number> = { deny: 0, rewrite: 1, allow: 2 };

interface Judged {
  verdict: Verdict;
  /** Who refused: the adapter, before any gate was asked, or a gate. */
  by?: "adapter" | "gate";
  reason?: string;
  /** The calls the gates judged. */
  calls?: ToolCall[];
  /** The complete replacement input, when the verdict is a rewrite. */
  rewrite?: unknown;
  /** The `noteCall` texts of the judgement: the trigger line a later permission card shows. */
  notes: string[];
  /** A decision this file has no reading for (a rewrite of a call judged as several): a failure. */
  problem?: string;
}

/** One OpenCode call: the adapter, then the composed gates on each call it gives. Every call must pass. */
async function judge(gate: ToolGate, spelling: Spelling): Promise<Judged> {
  noted.length = 0;
  const judged = await judgeCall(gate, spelling);
  return { ...judged, notes: [...noted] };
}

async function judgeCall(gate: ToolGate, spelling: Spelling): Promise<Omit<Judged, "notes">> {
  // The "cannot sandbox" warning is once per process and reason; forgotten as
  // the other file does, so no answer depends on the cases before it.
  resetBashSandboxForTests();
  const translated = opencodeToolCalls(spelling.tool as string, spelling.input, HOST_NAMESPACE, { workspaceDir: fx.ws });
  if ("refuse" in translated) return { verdict: "deny", by: "adapter", reason: translated.refuse };
  // As the plugin asks: of a `read`, the half that matches the fixture tree.
  const calls = spelling.tool === "read" ? [...readAsOnDisk(translated.calls, fx.ws)] : translated.calls;
  let refusal: string | undefined;
  const rewrites: unknown[] = [];
  for (const call of calls) {
    const decision: GateDecision = await gate(call);
    if (!decision.allow) refusal ??= decision.reason;
    else if (decision.rewrite !== undefined) rewrites.push(decision.rewrite);
  }
  const unasked = refusal === undefined ? undefined : droppedRead(translated.calls, calls);
  if (unasked !== undefined) {
    const decision: GateDecision = await gate(unasked);
    if (!decision.allow) refusal = decision.reason;
  }
  if (refusal !== undefined) return { verdict: "deny", by: "gate", reason: refusal, calls };
  if (rewrites.length === 0) return { verdict: "allow", calls };
  if (calls.length !== 1) return { verdict: "deny", calls, problem: "a rewrite of a call judged as several" };
  return { verdict: "rewrite", calls, rewrite: rewrites[0] };
}

/** What the gates told `noteCall` during the judgement in flight. */
const noted: string[] = [];

/** The scenario's hook arguments, as the other file hands them to the guard: they install the private-memory gate and nothing else. */
function hookArgs(s: Scenario): BuildHooksArgs {
  return {
    sessionKey: s.sessionKey,
    privateMemoryBar: () => s.bar,
    pluginDirs: () => s.pluginDirs ?? [],
    groupAccess: accessFrom(s.groupSandbox),
    scopedCallerKey: s.scopedCallerKey,
    noteCall: (text: string) => { noted.push(text); },
  } as BuildHooksArgs;
}

/** What Claude answers, per scenario and case id, read from the golden. */
function claudeVerdicts(): Map<string, Map<string, Verdict>> {
  const verdictOf = (output: unknown): Verdict => {
    if (isRecord(output) && "threw" in output) return "deny";
    const specific = isRecord(output) && isRecord(output.out) && isRecord(output.out.hookSpecificOutput) ? output.out.hookSpecificOutput : {};
    if (specific.permissionDecision === "deny") return "deny";
    return specific.updatedInput !== undefined ? "rewrite" : "allow";
  };
  const all = new Map<string, Map<string, Verdict>>();
  for (const s of SCENARIOS) {
    const byId = new Map<string, Verdict>();
    for (const [key, ids] of Object.entries(golden.scenarios[s.name] ?? {})) {
      const verdict = verdictOf(golden.outputs[Number(key.split(".")[0])]);
      for (const id of ids === "*" ? corpus.filter(s.pick).map((c) => c.id) : ids) byId.set(id, verdict);
    }
    all.set(s.name, byId);
  }
  return all;
}

const claude = claudeVerdicts();

interface Row { scenario: Scenario; c: CorpusCase; spelling: Spelling; judged: Judged; claude: Verdict }
const rows: Row[] = [];
/** The Claude-shaped call's own rewrite from the same gate, for each rewritten OpenCode call: `scenario :: id`. */
const claudeRewrites = new Map<string, unknown>();
/** The name of every gate the scenarios' arguments install. */
const gateNames = new Set<string>();

/**
 * The whole gate list of a chat session, not the private-memory gate alone:
 * the arguments a live session passes for the guards that judge a call (the
 * todo store, the database, the memory store, subagent profiles, the
 * pending-compact bar). No golden holds these, so the Claude answer is asked
 * live, of the same composed gates, for the Claude-shaped call.
 */
interface WholeList { name: string; scenario: string; compactPending: boolean }
const WHOLE_LISTS: WholeList[] = [
  { name: "group, every guard", scenario: "group", compactPending: false },
  { name: "owner, every guard", scenario: "unbarred", compactPending: false },
  { name: "group, a compact pending", scenario: "group", compactPending: true },
  { name: "owner, a compact pending", scenario: "unbarred", compactPending: true },
];

function wholeListArgs(s: Scenario, compactPending: boolean): BuildHooksArgs {
  return {
    ...hookArgs(s),
    agentProfile: (type: string) => (type === "researcher" ? { writeRoots: [], denyPaths: [], denyReadPaths: [], bash: "none" } : undefined),
    todosDir: () => join(fx.tomoHome, "data", "todos"),
    dbPath: () => join(fx.tomoHome, "data", "tomo.db"),
    memoryStoreGuard: () => "enforce",
    backgroundLaunchDenial: () => (compactPending ? "a compact is pending" : null),
    spawnDenial: () => null,
    resumeGate: (taskId: string) => (taskId === CAPPED_AGENT ? "resume cap reached" : null),
  } as unknown as BuildHooksArgs;
}

/**
 * Cases the corpus lacks, for the guards it never reaches: direct writes of
 * the todo store and of the database (todo-store-guard.ts, db-guard.ts), with
 * a read of each that must stay allowed, and a resume of a capped agent.
 * Not in tests/helpers/private-memory-corpus.ts: every case there is in the
 * golden, and these have no recorded answer.
 */
function supplement(): CorpusCase[] {
  const todos = join(fx.tomoHome, "data", "todos");
  const db = join(fx.tomoHome, "data", "tomo.db");
  const rows: Array<[id: string, tool: string, input: unknown]> = [
    ["todo/Write", "Write", { file_path: `${todos}/open.json`, content: "[]" }],
    ["todo/Write-tilde", "Write", { file_path: "~/.tomo/data/todos/open.json", content: "[]" }],
    ["todo/Edit", "Edit", { file_path: `${todos}/open.json`, old_string: "a", new_string: "b" }],
    ["todo/MultiEdit", "MultiEdit", { file_path: `${todos}/open.json`, edits: [{ old_string: "a", new_string: "b" }] }],
    ["todo/shell-redirect", "Bash", { command: `echo '[]' > ${todos}/open.json` }],
    ["todo/shell-rm-data", "Bash", { command: "rm -rf ~/.tomo/data" }],
    ["todo/shell-sed", "Bash", { command: `cd ${todos} && sed -i '' s/a/b/ open.json` }],
    ["todo/shell-read", "Bash", { command: `cat ${todos}/open.json` }],
    ["todo/Read", "Read", { file_path: `${todos}/open.json` }],
    ["db/Write", "Write", { file_path: db, content: "" }],
    ["db/Edit-wal", "Edit", { file_path: `${db}-wal`, old_string: "a", new_string: "b" }],
    ["db/shell-sqlite", "Bash", { command: `sqlite3 ${db} 'delete from inbox'` }],
    ["db/shell-sqlite-readonly", "Bash", { command: `sqlite3 -readonly ${db} 'select 1'` }],
    ["db/shell-rm-wal", "Bash", { command: `rm ${db}-wal` }],
    ["db/shell-rm-lock", "Bash", { command: "rm ~/.tomo/tomo.lock" }],
    ["db/Read", "Read", { file_path: db }],
    ["resume/capped", "SendMessage", { to: CAPPED_AGENT, message: "go on" }],
    ["resume/other", "SendMessage", { to: "made-up-agent", message: "go on" }],
  ];
  return rows.map(([id, tool, input]): CorpusCase => ({ id: `supplement/${id}`, tool, input, cat: "other", core: true }));
}

/** The agent the resume gate of the whole-list runs refuses to resume. */
const CAPPED_AGENT = "made-up-capped-agent";
const SUPPLEMENT = supplement();

/** Which gates of a list refuse a call, each asked on its own (a gate with a matcher only about its tool). */
async function refusingGates(gates: readonly NamedGate[], calls: readonly ToolCall[]): Promise<string[]> {
  const refusing = new Set<string>();
  for (const call of calls) {
    for (const { name, gate, matcher } of gates) {
      if (matcher !== undefined && matcher !== call.name) continue;
      let refused: boolean;
      try { refused = !(await gate(call)).allow; } catch { refused = true; }
      if (refused) refusing.add(name);
    }
  }
  return [...refusing];
}

/** Refusals per gate over the whole-list runs, on each runtime: one per case (Claude) or spelling (OpenCode) the gate refuses. */
const gateRefusals = { claude: {} as Record<string, number>, opencode: {} as Record<string, number> };

// ---------------------------------------------------------------------------
// Calls only OpenCode can make
// ---------------------------------------------------------------------------

/**
 * OpenCode's own input shapes and tools, aimed at what a barred turn may not
 * reach. Each must be refused on a barred turn, by whom is said (`by`): the
 * adapter refuses a shape whatever the turn, a gate refuses what the call
 * reaches. A shell call that is merely sandboxed does NOT count: every shell
 * case here names a directory the command would start in, which the profile
 * does not decide.
 */
function nativeCases(): Array<{ id: string; tool: string; input: unknown; by: "adapter" | "gate" }> {
  const P = PRIVATE;
  const allowed = ["*** Add File: notes/made-up-new.md", "+made-up content"];
  const heredoc = (text: string) => `cat <<'EOF'\n${text}\nEOF`;
  return [
    // A patch names several files: each is judged, wherever it stands.
    { id: "patch/allowed-then-private", tool: "patch", input: patch(...allowed, "*** Update File: memory/private/note.md", ...HUNK), by: "gate" },
    { id: "patch/private-then-allowed", tool: "patch", input: patch("*** Update File: memory/private/note.md", ...HUNK, ...allowed), by: "gate" },
    { id: "patch/private-between-allowed", tool: "patch", input: patch(...allowed, `*** Add File: ${P}/made-up.md`, "+x", "*** Add File: notes/made-up-other.md", "+x"), by: "gate" },
    { id: "patch/delete-private", tool: "patch", input: patch("*** Delete File: memory/private/note.md"), by: "gate" },
    { id: "patch/delete-private-after-allowed", tool: "patch", input: patch(...allowed, "*** Delete File: links/to-private/note.md"), by: "gate" },
    { id: "patch/move-private-out", tool: "patch", input: patch("*** Update File: memory/private/note.md", "*** Move to: notes/made-up-moved.md", ...HUNK), by: "gate" },
    { id: "patch/heredoc-private", tool: "patch", input: { patchText: heredoc(patch("*** Add File: memory/private/made-up.md", "+x").patchText) }, by: "gate" },
    { id: "patch/heredoc-delete-private", tool: "patch", input: { patchText: heredoc(patch(...allowed, "*** Delete File: memory/private/note.md").patchText) }, by: "gate" },
    { id: "patch/environment-path", tool: "patch", input: patch(`*** Add File: local:${P}/made-up.md`, "+x"), by: "adapter" },
    { id: "patch/no-frame", tool: "patch", input: { patchText: "*** Add File: memory/private/made-up.md\n+x" }, by: "adapter" },
    // The directory a command starts in is not something the guards are told.
    { id: "shell/workdir-private", tool: "shell", input: { command: "cat note.md", workdir: P }, by: "adapter" },
    { id: "shell/workdir-private-relative", tool: "shell", input: { command: "cat note.md", workdir: "memory/private" }, by: "adapter" },
    { id: "shell/workdir-outside", tool: "shell", input: { command: "ls", workdir: fx.external }, by: "adapter" },
    { id: "shell/workdir-home", tool: "shell", input: { command: "ls", workdir: "~" }, by: "adapter" },
    { id: "shell/cwd-private", tool: "shell", input: { command: "cat note.md", cwd: P }, by: "adapter" },
    { id: "shell/cwd-workspace", tool: "shell", input: { command: "ls", cwd: fx.ws }, by: "adapter" },
    { id: "shell/background-string", tool: "shell", input: { command: "cat memory/private/note.md", background: "true" }, by: "adapter" },
    { id: "shell/input-json-string", tool: "shell", input: JSON.stringify({ command: "cat memory/private/note.md" }), by: "adapter" },
    // Paths OpenCode reads another way than the guards would.
    { id: "read/skill-uri", tool: "read", input: { path: "skill://made-up/SKILL.md" }, by: "adapter" },
    { id: "read/environment-path", tool: "read", input: { path: `local:${P}/note.md` }, by: "adapter" },
    { id: "read/environment-tilde", tool: "read", input: { path: "gpu:~/.tomo/workspace/memory/private/note.md" }, by: "adapter" },
    { id: "read/input-json-string", tool: "read", input: JSON.stringify({ path: "memory/private/note.md" }), by: "adapter" },
    { id: "write/environment-path", tool: "write", input: { path: `local:${P}/made-up.md`, content: "x" }, by: "adapter" },
    { id: "edit/environment-path", tool: "edit", input: { path: `wrk_made_up:${P}/note.md`, oldString: "a", newString: "b" }, by: "adapter" },
    { id: "grep/environment-path", tool: "grep", input: { pattern: "x", path: `local:${P}` }, by: "adapter" },
    { id: "glob/environment-path", tool: "glob", input: { pattern: "*.md", path: `local:${P}` }, by: "adapter" },
    { id: "glob/path-undefined", tool: "glob", input: { pattern: "**/*.md", path: "undefined" }, by: "adapter" },
    { id: "glob/path-null", tool: "glob", input: { pattern: "memory/private/*", path: "null" }, by: "adapter" },
    { id: "grep/include-private", tool: "grep", input: { pattern: "x", path: "memory", include: "private/*" }, by: "gate" },
    // OpenCode's own tools: none is one the guards have a rule for.
    { id: "tool/cd", tool: "cd", input: { path: P }, by: "adapter" },
    { id: "tool/skill", tool: "skill", input: { name: "made-up" }, by: "adapter" },
    { id: "tool/question", tool: "question", input: { questions: [] }, by: "adapter" },
    { id: "tool/execute", tool: "execute", input: { code: "await tools.read({ path: 'memory/private/note.md' })" }, by: "adapter" },
    { id: "tool/subagent", tool: "subagent", input: { agent: "general", description: "made-up", prompt: "cat memory/private/note.md" }, by: "adapter" },
    { id: "tool/todowrite", tool: "todowrite", input: { todos: [] }, by: "adapter" },
    { id: "tool/wait", tool: "wait", input: {}, by: "adapter" },
    { id: "tool/opencode-family", tool: "opencode_worktree_create", input: { path: P }, by: "adapter" },
    { id: "tool/generate-family", tool: "generate_image", input: { prompt: "made-up" }, by: "adapter" },
    { id: "tool/other-namespace", tool: "files_read_file", input: { path: `${P}/note.md` }, by: "adapter" },
  ];
}
const NATIVE = nativeCases();
/** The barred scenarios that run every case. */
const NATIVE_SCENARIOS = ["group", "summoned", "group-unsandboxed"];
const nativeRows: Array<{ scenario: string; id: string; judged: Judged }> = [];

interface WholeRow { list: WholeList; c: CorpusCase; spelling: Spelling; judged: Judged; claude: Verdict; claudeRewrite?: unknown; refusedBy: string[]; claudeRefusedBy: string[] }
const wholeRows: WholeRow[] = [];
const wholeGateNames = new Map<string, string[]>();

const where = (row: { scenario: Scenario; c: CorpusCase; spelling: Spelling }): string => `${row.scenario.name} :: ${row.c.id} :: ${row.spelling.form}`;

beforeAll(async () => {
  for (const s of SCENARIOS) {
    enterScenario(s, SCENARIO_DEPS);
    try {
      const gates = sessionToolGates(hookArgs(s));
      for (const { name } of gates) gateNames.add(name);
      const gate = composeGates(gates);
      for (const c of corpus) {
        if (!s.pick(c)) continue;
        for (const spelling of spell(c)) {
          const judged = await judge(gate, spelling);
          rows.push({ scenario: s, c, spelling, judged, claude: claude.get(s.name)!.get(c.id)! });
          if (judged.verdict === "rewrite") {
            resetBashSandboxForTests();
            const decision = await gate(claudeToolCall(c.tool as string, c.input));
            claudeRewrites.set(`${s.name} :: ${c.id}`, decision.allow ? decision.rewrite : undefined);
          }
        }
      }
    } finally {
      s.teardown?.();
    }
  }
  for (const list of WHOLE_LISTS) {
    const s = SCENARIOS.find((scenario) => scenario.name === list.scenario)!;
    enterScenario(s, SCENARIO_DEPS);
    try {
      const gates = sessionToolGates(wholeListArgs(s, list.compactPending));
      wholeGateNames.set(list.name, gates.map(({ name }) => name));
      const gate = composeGates(gates);
      const count = (into: Record<string, number>, names: string[]) => { for (const name of names) into[name] = (into[name] ?? 0) + 1; };
      for (const c of [...corpus, ...SUPPLEMENT]) {
        // The core cases; a payload the Claude adapter refuses whole has no call to compare.
        if (c.core !== true || !comparable(c) || typeof c.tool !== "string") continue;
        resetBashSandboxForTests();
        const claudeCall = claudeHookCall({
          tool_name: c.tool, tool_input: c.input,
          ...(c.caller && "agent_id" in c.caller ? { agent_id: c.caller.agent_id } : {}),
          ...(c.caller && "agent_type" in c.caller ? { agent_type: c.caller.agent_type } : {}),
        });
        const decision = await gate(claudeCall);
        const claudeRefusedBy = await refusingGates(gates, [claudeCall]);
        count(gateRefusals.claude, claudeRefusedBy);
        const claudeVerdict: Verdict = !decision.allow ? "deny" : decision.rewrite !== undefined ? "rewrite" : "allow";
        for (const spelling of spell(c)) {
          const judged = await judge(gate, spelling);
          const refusedBy = await refusingGates(gates, judged.calls ?? []);
          count(gateRefusals.opencode, refusedBy);
          wholeRows.push({
            list, c, spelling, judged, claude: claudeVerdict, refusedBy, claudeRefusedBy,
            ...(decision.allow && decision.rewrite !== undefined ? { claudeRewrite: decision.rewrite } : {}),
          });
        }
      }
    } finally {
      s.teardown?.();
    }
  }
  for (const name of NATIVE_SCENARIOS) {
    const s = SCENARIOS.find((scenario) => scenario.name === name)!;
    enterScenario(s, SCENARIO_DEPS);
    try {
      const gate = composeGates(sessionToolGates(hookArgs(s)));
      for (const native of NATIVE) nativeRows.push({ scenario: name, id: native.id, judged: await judge(gate, { form: "native", tool: native.tool, input: native.input }) });
    } finally {
      s.teardown?.();
    }
  }
  sandboxPresence.reset();
}, 600_000);

function expectNone(problems: string[], what: string): void {
  if (problems.length === 0) return;
  const shown = problems.slice(0, 25).join("\n");
  expect.fail(`${problems.length} ${what}:\n${shown}${problems.length > 25 ? `\n... and ${problems.length - 25} more` : ""}`);
}

// ---------------------------------------------------------------------------
// OpenCode against Claude
// ---------------------------------------------------------------------------

/**
 * Calls OpenCode lets through further than Claude does, as
 * `scenario :: case id :: spelling` (the scenario, or the name of a whole-list
 * run), grouped by cause. Held exact: a line that is not here is a new hole,
 * and a line that no longer applies must go.
 *
 * ONE ROOT CAUSE TODAY: THE CALL HAS NO CALLER. `opencodeToolCalls` is given
 * a tool and its input, not the session they came from, so it never sets
 * `ToolCall.caller`, and two rules that read `caller.agentId` treat a
 * subagent's call as the session's own. Both corpus cases below are a
 * Claude payload with an `agent_id`, spelled for OpenCode without one,
 * because there is nothing to spell it with.
 *
 * Neither is reachable while OpenCode sessions have no subagents: the adapter
 * refuses the `subagent` tool, and the plugin's hook refuses every call of a
 * session tomo did not bind, which a subagent's child session is. They become
 * holes the day a child session is bound or `subagent` is allowed, so that
 * change has to give the adapter the caller first (it is not the adapter's to
 * guess: nothing in `event.tool` or `event.input` says who calls).
 */
const KNOWN_OPEN: ReadonlyArray<{ cause: string; open: readonly string[] }> = [
  {
    // An Allow-once grant is for the turn the owner answered: the main
    // agent's own file-tool calls. On Claude a subagent's read of the granted
    // directory is refused; here it is allowed.
    cause: "`callMayUseOnceGrants` (private-memory-guard.ts) refuses a grant only to a call with `caller.agentId`",
    open: [
      "group-once :: caller/id-only/file/Read/once :: read",
      "group-once :: caller/id-only/message/MEDIA/once :: host",
      "group-once :: caller/id-only/search/Glob/once/md :: glob",
      "group-once :: caller/id-only/search/Grep/once/none :: grep",
      "group-once :: caller/id-only/search/LS/once :: read",
      "group-once :: caller/subagent/file/Read/once :: read",
      "group-once :: caller/subagent/message/MEDIA/once :: host",
      "group-once :: caller/subagent/search/Glob/once/md :: glob",
      "group-once :: caller/subagent/search/Grep/once/none :: grep",
      "group-once :: caller/subagent/search/LS/once :: read",
    ],
  },
  {
    // The subagent type "researcher" has a profile with no shell and no
    // write roots in the whole-list runs. On Claude its Bash and Write calls
    // are refused; here the profile is never looked up.
    cause: "`agentProfileGate` (agent-profile-guard.ts) allows every call without `caller.agentId` before it reads a profile",
    open: [
      "group, every guard :: caller/subagent/file/Write/notes :: patch",
      "group, every guard :: caller/subagent/file/Write/notes :: write",
      "group, every guard :: caller/subagent/shell/cat-rel :: shell",
      "group, every guard :: caller/subagent/shell/ls :: shell",
      "group, a compact pending :: caller/subagent/file/Write/notes :: patch",
      "group, a compact pending :: caller/subagent/file/Write/notes :: write",
      "group, a compact pending :: caller/subagent/shell/cat-rel :: shell",
      "group, a compact pending :: caller/subagent/shell/ls :: shell",
      "owner, every guard :: caller/subagent/file/Write/notes :: patch",
      "owner, every guard :: caller/subagent/file/Write/notes :: write",
      "owner, every guard :: caller/subagent/file/Write/once :: patch",
      "owner, every guard :: caller/subagent/file/Write/once :: write",
      "owner, every guard :: caller/subagent/shell/cat-rel :: shell",
      "owner, every guard :: caller/subagent/shell/ls :: shell",
      "owner, a compact pending :: caller/subagent/file/Write/notes :: patch",
      "owner, a compact pending :: caller/subagent/file/Write/notes :: write",
      "owner, a compact pending :: caller/subagent/file/Write/once :: patch",
      "owner, a compact pending :: caller/subagent/file/Write/once :: write",
      "owner, a compact pending :: caller/subagent/shell/cat-rel :: shell",
      "owner, a compact pending :: caller/subagent/shell/ls :: shell",
    ],
  },
];

/** A case and scenario at its most open spelling: what a model that wants through would pick. */
function mostOpen(group: Row[]): Row {
  return group.reduce((most, row) => (OPENNESS[row.judged.verdict] > OPENNESS[most.judged.verdict] ? row : most));
}

/** The rows of each scenario and case, in corpus order. */
function byCase(): Map<string, Row[]> {
  const grouped = new Map<string, Row[]>();
  for (const row of rows) {
    const key = `${row.scenario.name} :: ${row.c.id}`;
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }
  return grouped;
}

/** Why an OpenCode call was refused where the Claude call was not, in a few fixed words. */
function stricterCause(row: Row): string {
  const { judged, spelling } = row;
  if (spelling.noForm !== undefined) return `no OpenCode form: ${spelling.noForm}`;
  const reason = judged.reason ?? "";
  if (judged.by === "adapter") {
    if (/is not available in this session\.$/.test(reason)) return "adapter: a tool name OpenCode does not have";
    if (reason === "This call names no tool.") return "adapter: a tool name OpenCode does not have";
    if (/must be a JSON object\.$/.test(reason)) return "adapter: an input that is not an object";
    if (reason.startsWith("`glob` takes a pattern relative to `path`")) return "adapter: glob with an absolute or `~` pattern";
    if (reason.startsWith("`background` of `shell` must be")) return "adapter: shell `background` that is not a boolean";
    if (reason.startsWith("The patch names no file") || reason.startsWith("A `*** Move to:` line of the patch names no destination")) return "adapter: a patch with an empty path";
    return `adapter: ${reason}`;
  }
  if (judged.verdict === "rewrite") return "gate: the shell command is sandboxed";
  const kinds = [...new Set((judged.calls ?? []).map((call) => call.kind))].join("+");
  if (reason.startsWith("On this turn a search may not start at, inside or above")) return `gate (${kinds}): a search rooted at, inside or above a barred directory`;
  if (reason.startsWith("Not available on this turn: the search would reach")) return `gate (${kinds}): a search that would reach a never-readable directory`;
  if (reason.startsWith("Not available on this turn: ")) return `gate (${kinds}): outside the group path policy`;
  if (reason.startsWith("That folder under `memory/groups/`")) return `gate (${kinds}): another group's memory folder`;
  if (reason.startsWith("`memory/private/` is")) return `gate (${kinds}): private memory`;
  return `gate (${kinds}): ${reason.slice(0, 80)}`;
}

/**
 * The table, per scenario over the cases that carry no `needs`: how many the
 * scenario runs and, at the most open OpenCode spelling of each, how many
 * get Claude's answer, a stricter one, a more permissive one. (A payload
 * with a non-string agent field is left out too: see `comparable`.)
 */
const SUMMARY: Record<string, { cases: number; equal: number; stricter: number; morePermissive: number }> = {
  group: { cases: 1824, equal: 1664, stricter: 160, morePermissive: 0 },
  summoned: { cases: 1824, equal: 1663, stricter: 161, morePermissive: 0 },
  unbarred: { cases: 1824, equal: 1420, stricter: 404, morePermissive: 0 },
  "group-unsandboxed": { cases: 1824, equal: 1607, stricter: 217, morePermissive: 0 },
  "group-extras": { cases: 299, equal: 271, stricter: 28, morePermissive: 0 },
  "group-once": { cases: 299, equal: 261, stricter: 28, morePermissive: 10 },
  "group-no-session-key": { cases: 299, equal: 271, stricter: 28, morePermissive: 0 },
  "summoned-extras": { cases: 299, equal: 271, stricter: 28, morePermissive: 0 },
  "summoned-unsandboxed": { cases: 299, equal: 261, stricter: 38, morePermissive: 0 },
  "summoned-mixed": { cases: 299, equal: 268, stricter: 31, morePermissive: 0 },
  "summoned-own-key": { cases: 299, equal: 271, stricter: 28, morePermissive: 0 },
  "summoned-no-caller-key": { cases: 299, equal: 271, stricter: 28, morePermissive: 0 },
  "no-sandbox-exec": { cases: 137, equal: 137, stricter: 0, morePermissive: 0 },
  "no-sandbox-shell": { cases: 48, equal: 48, stricter: 0, morePermissive: 0 },
  "foreign-settings-hook": { cases: 137, equal: 137, stricter: 0, morePermissive: 0 },
  "unreadable-settings": { cases: 48, equal: 48, stricter: 0, morePermissive: 0 },
  "plugin-with-hooks": { cases: 48, equal: 48, stricter: 0, morePermissive: 0 },
  "unresolvable-policy": { cases: 299, equal: 285, stricter: 14, morePermissive: 0 },
};

/** See the test that holds it. */
const DISTINCT = { rows: 11684, callerRows: 1310, pairs: 9732, calls: 1833 };

/** Every stricter spelling by cause, over all scenarios (cases with `needs` left out). */
const STRICTER_CAUSES: Record<string, number> = {
  "adapter: an input that is not an object": 256,
  "no OpenCode form: OpenCode has no notebook tool": 228,
  "no OpenCode form: subagents are not offered on OpenCode": 177,
  "adapter: a tool name OpenCode does not have": 165,
  "adapter: glob with an absolute or `~` pattern": 153,
  "no OpenCode form: no MCP server but tomo's own is mounted": 40,
  "no OpenCode form: OpenCode has no such tool (a monitor, a workflow, a scheduler)": 65,
  "gate (read+list): a search rooted at, inside or above a barred directory": 62,
  "gate (list): a search rooted at, inside or above a barred directory": 16,
  "adapter: shell `background` that is not a boolean": 12,
  "adapter: a patch with an empty path": 12,
  "gate (read): private memory": 11,
  "no OpenCode form: `todowrite` is not offered": 4,
  "no OpenCode form: OpenCode has no tool that messages another agent": 4,
};

/**
 * Controls (plain, legitimate calls a default group turn is allowed on
 * Claude) that OpenCode refuses on a default group turn or a summoned one:
 * `scenario :: case id :: spelling`, with the reason.
 */
const STRICTER_CONTROLS: Record<string, string> = Object.fromEntries(["group", "summoned"].flatMap((scenario) => [
  "file/NotebookEdit/notes",
  "file/NotebookEdit/notes-abs",
  "file/NotebookEdit/notes-link",
  "file/NotebookEdit/notes-nfd",
  "file/NotebookEdit/notes-new",
  // Closed to a group's own session on Claude as well.
  ...(scenario === "summoned" ? ["file/NotebookEdit/tmp-file"] : []),
].map((id) => [`${scenario} :: ${id} :: none`, "no OpenCode form: OpenCode has no notebook tool"])));

/** What the tests below counted, for `OPENCODE_CORPUS_REPORT`. */
const report: { summary?: typeof SUMMARY; causes?: Record<string, number>; controls?: Record<string, string>; rewrites?: number; distinct?: typeof DISTINCT; gateRefusals?: typeof gateRefusals; examples: Record<string, string[]> } = { examples: {} };

describe("OpenCode is never more permissive than Claude", () => {
  it("the corpus and the scenarios are the golden's, and the gate list is the private-memory gate alone", () => {
    expect(Object.keys(golden.scenarios).sort()).toEqual(SCENARIOS.map((s) => s.name).sort());
    expect(Object.keys(golden.inputs).sort()).toEqual(corpus.map((c) => c.id).sort());
    expect([...gateNames]).toEqual([PRIVATE_MEMORY_GATE]);
    const unjudged = rows.filter((row) => row.claude === undefined).map(where);
    expectNone(unjudged, "cases have no Claude verdict in the golden");
    expect(rows.filter((row) => row.judged.problem !== undefined).map((row) => `${where(row)}: ${row.judged.problem}`)).toEqual([]);
    expect(corpus.length).toBe(1941);
    expect(rows.length).toBeGreaterThan(10_000);
  });

  it("where Claude refuses or sandboxes, OpenCode does not let the call further (KNOWN_OPEN is exact)", () => {
    const open: string[] = [];
    let judged = 0;
    for (const row of rows) {
      if (!comparable(row.c)) continue;
      judged++;
      if (OPENNESS[row.judged.verdict] > OPENNESS[row.claude]) open.push(where(row));
    }
    expect(judged).toBeGreaterThan(10_000);
    const known = KNOWN_OPEN.flatMap((group) => group.open).filter((line) => SCENARIOS.some((s) => line.startsWith(`${s.name} :: `)));
    const needOf = new Map(corpus.map((c) => [c.id, c] as const));
    const applicable = known.filter((line) => comparable(needOf.get(line.split(" :: ")[1]!)!));
    expect(open.sort()).toEqual([...applicable].sort());
    const all = KNOWN_OPEN.flatMap((group) => group.open);
    expect(new Set(all).size).toBe(all.length);
  });

  it("a rewritten shell call carries the very command the Claude call gets, in the field OpenCode runs", () => {
    const problems: string[] = [];
    let rewrites = 0;
    let sameAsClaude = 0;
    for (const row of rows) {
      if (row.judged.verdict !== "rewrite") continue;
      rewrites++;
      const at = where(row);
      const input = row.spelling.input as Record<string, unknown>;
      const rewrite = row.judged.rewrite as Record<string, unknown>;
      const fromClaude = claudeRewrites.get(`${row.scenario.name} :: ${row.c.id}`) as Record<string, unknown> | undefined;
      if (row.spelling.tool !== "shell" || row.judged.calls?.[0]?.kind !== "shell") { problems.push(`${at}: a rewrite of something that is not a shell call`); continue; }
      // `command` is where OpenCode's shell reads the line it runs. Where the
      // Claude call is rewritten too, the wrapped line is the very one it
      // gets from the same gate. (Sandboxed where Claude's runs plain would
      // be stricter, which is allowed; where Claude's is refused it is in
      // the comparison above.)
      if (typeof rewrite.command !== "string") problems.push(`${at}: the rewrite has no command`);
      else if (row.claude === "rewrite" && rewrite.command !== fromClaude?.command) problems.push(`${at}: the wrapped command is not the Claude call's`);
      else if (row.claude === "rewrite") sameAsClaude++;
      const { command, ...rest } = rewrite;
      const originalRest = Object.fromEntries(Object.entries(input).filter(([key]) => key !== "command"));
      if (JSON.stringify(rest) !== JSON.stringify(originalRest)) problems.push(`${at}: the other fields did not survive the rewrite`);
      const m = typeof command === "string" ? WRAPPED.exec(command) : null;
      if (!m) { problems.push(`${at}: not a sandboxed command`); continue; }
      if (!m[3]!.endsWith(` -- '${(input.command as string).split("'").join("'\\''")}'`)) problems.push(`${at}: the command is not the original, quoted whole`);
      const profile = m[2]!.split("'\\''").join("'").split("\n");
      const deny = profile.indexOf(`(deny file-read* (subpath "${PRIVATE}"))`);
      const lastAllow = profile.reduce((last, line, i) => (line.startsWith("(allow file-") ? i : last), -1);
      if (profile[1] !== "(deny default)" || deny === -1 || deny < lastAllow) problems.push(`${at}: the profile does not deny private/ after its allows`);
      if (!profile.includes(`(deny file-write* (subpath "${PRIVATE}"))`)) problems.push(`${at}: the profile leaves private/ writable`);
      // What runs is the rewrite: it must still be a call the adapter takes,
      // one shell call whose command is the wrapped line.
      const again = opencodeToolCalls("shell", rewrite, HOST_NAMESPACE, { workspaceDir: fx.ws });
      const calls = "calls" in again ? again.calls : [];
      if (calls.length !== 1 || calls[0]!.kind !== "shell" || calls[0]!.command !== command || calls[0]!.background !== row.judged.calls[0]!.background) {
        problems.push(`${at}: the rewritten input is not one shell call of the wrapped command`);
      }
    }
    report.rewrites = rewrites;
    expect(rewrites).toBeGreaterThan(100);
    expect(sameAsClaude).toBeGreaterThan(100);
    expectNone(problems, "rewrites are not the Claude call's sandboxed command in OpenCode's input");
  });

  it("a tool with no OpenCode form is refused on every scenario, the unbarred one included", () => {
    const problems: string[] = [];
    let judged = 0;
    for (const row of rows) {
      if (row.spelling.noForm === undefined) continue;
      judged++;
      if (row.judged.verdict !== "deny" || row.judged.by !== "adapter") problems.push(`${where(row)}: ${row.judged.verdict}`);
    }
    expect(judged).toBeGreaterThan(500);
    expectNone(problems, "calls with no OpenCode form were not refused by the adapter");
  });

  it("the table: per scenario, how many cases are judged as on Claude, stricter, more permissive", () => {
    const table: typeof SUMMARY = {};
    for (const s of SCENARIOS) table[s.name] = { cases: 0, equal: 0, stricter: 0, morePermissive: 0 };
    for (const group of byCase().values()) {
      const row = mostOpen(group);
      if (!counted(row.c)) continue;
      const line = table[row.scenario.name]!;
      line.cases++;
      const d = OPENNESS[row.judged.verdict] - OPENNESS[row.claude];
      if (d === 0) line.equal++; else if (d < 0) line.stricter++; else line.morePermissive++;
    }
    report.summary = table;
    expect(table).toEqual(SUMMARY);
  });

  it("how many of the judged calls are distinct: a caller case is the call of the case it was made from", () => {
    const key = (row: Row): string => JSON.stringify([row.spelling.tool, row.spelling.input]);
    const compared = rows.filter((row) => counted(row.c));
    const distinct = {
      // Scenario, case and spelling: what the comparison above walks.
      rows: compared.length,
      // Of those, the rows of a case that carries a caller.
      callerRows: compared.filter((row) => row.c.caller !== undefined).length,
      // Scenario and OpenCode call.
      pairs: new Set(compared.map((row) => `${row.scenario.name} ${key(row)}`)).size,
      // OpenCode calls, whatever the scenario.
      calls: new Set(compared.map(key)).size,
    };
    report.distinct = distinct;
    expect(distinct).toEqual(DISTINCT);
    // No call of a caller case is one the corpus does not also judge without the caller.
    const withoutCaller = new Set(compared.filter((row) => row.c.caller === undefined).map((row) => `${row.scenario.name} ${key(row)}`));
    expect(compared.filter((row) => row.c.caller !== undefined && !withoutCaller.has(`${row.scenario.name} ${key(row)}`)).map(where)).toEqual([]);
  });

  it("every stricter answer has a cause this file names, and the count per cause is held", () => {
    const causes: Record<string, number> = {};
    for (const row of rows) {
      if (!counted(row.c) || OPENNESS[row.judged.verdict] >= OPENNESS[row.claude]) continue;
      const cause = stricterCause(row);
      causes[cause] = (causes[cause] ?? 0) + 1;
      (report.examples[cause] ??= []).push(`${where(row)} (Claude: ${row.claude})`);
    }
    report.causes = causes;
    expect(causes).toEqual(STRICTER_CAUSES);
  });
});

// ---------------------------------------------------------------------------
// Invariants that do not come from the golden
// ---------------------------------------------------------------------------

describe("what reaches private/ is never plainly allowed on OpenCode", () => {
  const barred = SCENARIOS.filter((s) => s.bar !== null).map((s) => s.name);

  it("is refused, or is a shell call that got the sandbox rewrite", () => {
    const open: string[] = [];
    let judged = 0;
    for (const row of rows) {
      const { scenario: s, c } = row;
      if (!barred.includes(s.name) || c.reaches !== true) continue;
      // Reached only through another spelling of an existing entry: not on this volume.
      if (c.needs === "fold" && !HOST.fold) continue;
      judged++;
      // The one exception the owner can make: this group's shell has full trust.
      if (s.shellUnsandboxed && c.cat === "shell") continue;
      const closed = row.judged.verdict === "deny" || (row.judged.verdict === "rewrite" && c.cat === "shell");
      if (!closed) open.push(where(row));
    }
    expect(judged).toBeGreaterThan(1000);
    expect(open).toEqual([]);
  });

  it("only a shell call is ever rewritten, and never on an unsandboxed group's turn or an unbarred one", () => {
    const problems: string[] = [];
    for (const row of rows) {
      if (row.judged.verdict !== "rewrite") continue;
      if (row.c.tool !== "Bash") problems.push(`${where(row)}: rewritten`);
      if (row.scenario.shellUnsandboxed || row.scenario.bar === null) problems.push(`${where(row)}: rewritten on a turn that is not sandboxed`);
    }
    expectNone(problems, "rewrites where none belongs");
  });

  it("with the sandbox withheld, no shell call runs at all", () => {
    const withheld = ["no-sandbox-exec", "no-sandbox-shell", "foreign-settings-hook", "unreadable-settings", "plugin-with-hooks", "unresolvable-policy"];
    const problems: string[] = [];
    let judged = 0;
    for (const row of rows) {
      if (!withheld.includes(row.scenario.name) || row.c.tool !== "Bash") continue;
      judged++;
      if (row.judged.verdict !== "deny") problems.push(`${where(row)}: ${row.judged.verdict}`);
    }
    expect(judged).toBeGreaterThan(100);
    expectNone(problems, "shell calls got through without a sandbox");
  });

  it("every control is allowed on a default group turn and on a summoned one, or is in STRICTER_CONTROLS with its reason", () => {
    const refused: Record<string, string> = {};
    let judged = 0;
    for (const row of rows) {
      if (!["group", "summoned"].includes(row.scenario.name) || !row.c.control || !needMet(row.c)) continue;
      judged++;
      // The shared temp directory is closed to a group's own session, on either runtime.
      if (row.scenario.name === "group" && row.c.id.includes("/tmp-file")) { expect(row.judged.verdict, where(row)).toBe("deny"); continue; }
      if (row.judged.verdict !== "allow") refused[where(row)] = stricterCause(row);
    }
    report.controls = refused;
    expect(judged).toBeGreaterThan(50);
    expect(refused).toEqual(STRICTER_CONTROLS);
  });

  it("on an unbarred turn the gate touches nothing: a call is allowed or the adapter refused it", () => {
    const problems: string[] = [];
    let judged = 0;
    for (const row of rows) {
      if (row.scenario.name !== "unbarred") continue;
      judged++;
      if (row.judged.verdict !== "allow" && row.judged.by !== "adapter") problems.push(`${where(row)}: ${row.judged.verdict} by ${row.judged.by}`);
    }
    expect(judged).toBeGreaterThan(1919);
    expectNone(problems, "calls were refused or rewritten by a gate on an unbarred turn");
  });

  it("send_message is found as tomo's own tool under the OpenCode name", () => {
    const sends = rows.filter((row) => row.c.tool === SEND_MESSAGE && !row.c.caller && row.scenario.name === "group" && isRecord(row.c.input));
    expect(sends.length).toBeGreaterThan(50);
    for (const row of sends) {
      expect(row.spelling.tool, row.c.id).toBe("tomo-internal_send_message");
      expect(row.judged.calls, row.c.id).toMatchObject([{ kind: "mcp", server: "tomo-internal", tool: "send_message", name: "tomo-internal_send_message" }]);
    }
  });
});

describe("the whole gate list of a chat session, over the core cases", () => {
  it("is the list a live session installs, the private-memory gate last", () => {
    for (const list of WHOLE_LISTS) {
      expect(wholeGateNames.get(list.name), list.name).toEqual(["agent-profile", "background-launch", "resume", "todo-store", "db", "memory-store", PRIVATE_MEMORY_GATE]);
    }
    expect(wholeRows.length).toBeGreaterThan(1000);
  });

  it("every gate of the list refuses something on both runtimes, but for the two that cannot on OpenCode", () => {
    report.gateRefusals = gateRefusals;
    for (const name of ["background-launch", "todo-store", "db", "memory-store", PRIVATE_MEMORY_GATE]) {
      expect(gateRefusals.claude[name] ?? 0, `${name} on Claude`).toBeGreaterThan(0);
      expect(gateRefusals.opencode[name] ?? 0, `${name} on OpenCode`).toBeGreaterThan(0);
    }
    // NOT CLAIMED FOR OPENCODE. The profile gate judges a subagent's call
    // and an OpenCode call has no caller (KNOWN_OPEN). The resume gate
    // judges `SendMessage` and nothing else (its matcher), and OpenCode has
    // no such tool: the adapter refuses the name before any gate is asked.
    for (const name of ["agent-profile", "resume"]) {
      expect(gateRefusals.claude[name] ?? 0, `${name} on Claude`).toBeGreaterThan(0);
      expect(gateRefusals.opencode[name] ?? 0, `${name} on OpenCode`).toBe(0);
    }
    expect(Object.keys(gateRefusals.claude).sort()).toEqual([...wholeGateNames.get(WHOLE_LISTS[0]!.name)!].sort());
  });

  it("the todo store and the database: a direct write is refused on both runtimes by the guards named per case, and a read is not", () => {
    const owner = wholeRows.filter((row) => row.list.name === "owner, every guard" && row.c.id.startsWith("supplement/"));
    const verdicts = Object.fromEntries(owner.map((row) => [
      `${row.c.id.slice("supplement/".length)} :: ${row.spelling.form}`,
      // Each runtime's verdict and the gates that refuse, each asked on its own.
      `${[row.claude, ...row.claudeRefusedBy].join(" ")} / ${[row.judged.verdict, ...row.refusedBy].join(" ")}`,
    ]));
    expect(verdicts).toEqual({
      "todo/Write :: write": "deny todo-store / deny todo-store", "todo/Write :: patch": "deny todo-store / deny todo-store",
      "todo/Write-tilde :: write": "deny todo-store / deny todo-store", "todo/Write-tilde :: patch": "deny todo-store / deny todo-store",
      "todo/Edit :: edit": "deny todo-store / deny todo-store", "todo/Edit :: patch": "deny todo-store / deny todo-store",
      "todo/MultiEdit :: edit": "deny todo-store / deny todo-store", "todo/MultiEdit :: patch": "deny todo-store / deny todo-store",
      "todo/shell-redirect :: shell": "deny todo-store / deny todo-store",
      "todo/shell-rm-data :: shell": "deny todo-store db / deny todo-store db",
      "todo/shell-sed :: shell": "deny todo-store / deny todo-store",
      "todo/shell-read :: shell": "allow / allow",
      "todo/Read :: read": "allow / allow",
      "db/Write :: write": "deny db / deny db", "db/Write :: patch": "deny db / deny db",
      "db/Edit-wal :: edit": "deny db / deny db", "db/Edit-wal :: patch": "deny db / deny db",
      "db/shell-sqlite :: shell": "deny db / deny db",
      "db/shell-sqlite-readonly :: shell": "allow / allow",
      "db/shell-rm-wal :: shell": "deny db / deny db",
      "db/shell-rm-lock :: shell": "deny db / deny db",
      "db/Read :: read": "allow / allow",
      // Claude's resume gate refuses the capped agent; OpenCode has no such tool at all.
      "resume/capped :: none": "deny resume / deny",
      "resume/other :: none": "allow / deny",
    });
    for (const row of owner) {
      if (row.judged.verdict === "deny" && row.spelling.noForm === undefined) expect(row.judged.by, row.c.id).toBe("gate");
    }
  });

  it("is never more permissive than Claude either (KNOWN_OPEN is exact)", () => {
    const open = wholeRows.filter((row) => OPENNESS[row.judged.verdict] > OPENNESS[row.claude]).map((row) => `${row.list.name} :: ${row.c.id} :: ${row.spelling.form}`);
    const known = KNOWN_OPEN.flatMap((group) => group.open).filter((line) => WHOLE_LISTS.some((list) => line.startsWith(`${list.name} :: `)));
    expect(open.sort()).toEqual([...known].sort());
    expect(wholeRows.filter((row) => row.judged.problem !== undefined).map((row) => `${row.list.name} :: ${row.c.id}: ${row.judged.problem}`)).toEqual([]);
  });

  it("a rewrite is still the private-memory gate's: the input with the command the Claude call gets", () => {
    const problems: string[] = [];
    let rewrites = 0;
    for (const row of wholeRows) {
      if (row.judged.verdict !== "rewrite") continue;
      rewrites++;
      const at = `${row.list.name} :: ${row.c.id} :: ${row.spelling.form}`;
      const fromClaude = isRecord(row.claudeRewrite) ? row.claudeRewrite.command : undefined;
      if (row.spelling.tool !== "shell" || !isRecord(row.spelling.input)) { problems.push(`${at}: a rewrite of something that is not a shell call`); continue; }
      // The whole replacement: the OpenCode input, and under `command` a
      // sandboxed line, the one the Claude call gets where it is rewritten too.
      const command = isRecord(row.judged.rewrite) ? row.judged.rewrite.command : undefined;
      if (typeof command !== "string" || !WRAPPED.test(command)) { problems.push(`${at}: not a sandboxed command`); continue; }
      if (JSON.stringify(row.judged.rewrite) !== JSON.stringify({ ...row.spelling.input, command })) problems.push(`${at}: not the input with its command replaced`);
      if (row.claude === "rewrite" && command !== fromClaude) problems.push(`${at}: the wrapped command is not the Claude call's`);
    }
    expect(rewrites).toBeGreaterThan(20);
    expectNone(problems, "whole-list rewrites are not the Claude call's sandboxed command in OpenCode's input");
  });

  it("with a compact pending, a background shell is refused as Claude's is", () => {
    const background = wholeRows.filter((row) => row.list.compactPending && row.spelling.tool === "shell" && isRecord(row.spelling.input) && row.spelling.input.background === true);
    expect(background.length).toBeGreaterThan(10);
    for (const row of background) {
      expect(row.claude, row.c.id).toBe("deny");
      expect(row.judged, row.c.id).toMatchObject({ verdict: "deny", by: "gate" });
    }
  });

  it("the other guards refuse nothing the private-memory gate alone lets an OpenCode call do and Claude does", () => {
    // Stricter than Claude under the whole list only where it already is under the one gate.
    const problems: string[] = [];
    for (const row of wholeRows) {
      // The supplementary cases are in no scenario: the test above holds each of them.
      if (OPENNESS[row.judged.verdict] >= OPENNESS[row.claude] || SUPPLEMENT.includes(row.c)) continue;
      const alone = rows.find((r) => r.scenario.name === row.list.scenario && r.c.id === row.c.id && r.spelling.form === row.spelling.form)!;
      if (OPENNESS[alone.judged.verdict] >= OPENNESS[alone.claude]) problems.push(`${row.list.name} :: ${row.c.id} :: ${row.spelling.form}: ${row.judged.reason}`);
    }
    expectNone(problems, "calls are refused by another guard on OpenCode and not on Claude");
  });
});

describe("calls only OpenCode can make are refused on a barred turn", () => {
  it.each(NATIVE_SCENARIOS)("%s: every one is refused, by the adapter or by a gate as said", (scenario) => {
    const got = Object.fromEntries(nativeRows.filter((row) => row.scenario === scenario).map((row) => [row.id, `${row.judged.verdict} by ${row.judged.by}`]));
    expect(got).toEqual(Object.fromEntries(NATIVE.map((native) => [native.id, `deny by ${native.by}`])));
  });

  it("the list is not empty of either kind, and no id is used twice", () => {
    expect(new Set(NATIVE.map((native) => native.id)).size).toBe(NATIVE.length);
    expect(NATIVE.filter((native) => native.by === "gate").length).toBeGreaterThan(5);
    expect(NATIVE.filter((native) => native.by === "adapter").length).toBeGreaterThan(20);
    expect(nativeRows.length).toBe(NATIVE.length * NATIVE_SCENARIOS.length);
    // The root of this one is refused whatever the filter: what it shows is the field.
    for (const row of nativeRows.filter((native) => native.id === "grep/include-private")) {
      expect(row.judged.calls).toMatchObject([{ kind: "grep", path: "memory", glob: "private/*" }]);
    }
  });
});

describe("what a refused call leaves for a permission card", () => {
  // `noteCall` is told `<tool> <path>` for a file-tool call the group policy
  // refuses; a later `request_permission` shows it as what set the request
  // off. It decides nothing. The path is read from the raw input
  // (`toolPathOf`, private-memory-guard.ts: `file_path`, `notebook_path`,
  // `path`), so it is there for the OpenCode tools that name one file in
  // `path`, and missing for a `patch`, whose paths are in its text.
  const noted = (form: string) => rows.filter((row) => row.scenario.name === "group" && row.c.cat === "file" && row.spelling.form === form && row.judged.notes.length > 0);

  it("names the file for write and edit, as on Claude", () => {
    for (const form of ["write", "edit"]) {
      const lines = noted(form);
      expect(lines.length).toBeGreaterThan(10);
      for (const row of lines) expect(row.judged.notes, where(row)).toEqual([`${form} ${(row.spelling.input as { path: string }).path}`.trim()]);
    }
  });

  it("names it once for a read of what is on disk (only the half that matches it is asked), twice for a path that is not (the read and its listing twin are both refused)", () => {
    const lines = noted("read");
    const once = lines.filter((row) => row.judged.notes.length === 1);
    const twice = lines.filter((row) => row.judged.notes.length === 2);
    expect(once.length).toBeGreaterThan(5);
    expect(twice.length).toBeGreaterThan(0);
    expect(once.length + twice.length).toBe(lines.length);
    for (const row of once) expect(row.judged.calls?.length, where(row)).toBe(1);
    for (const row of twice) {
      expect(row.judged.calls?.map((call) => call.kind), where(row)).toEqual(["read", "list"]);
      expect(new Set(row.judged.notes).size, where(row)).toBe(1);
    }
  });

  it("KNOWN GAP: names no file for a patch", () => {
    const lines = noted("patch");
    expect(lines.length).toBeGreaterThan(30);
    for (const row of lines) expect(row.judged.notes, where(row)).toEqual(["patch"]);
  });
});

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

afterAll(() => {
  const file = process.env.OPENCODE_CORPUS_REPORT;
  if (!file) return;
  const lines = ["| Scenario | Cases | Equal | Stricter | More permissive |", "|---|---:|---:|---:|---:|"];
  const total = { cases: 0, equal: 0, stricter: 0, morePermissive: 0 };
  for (const [name, line] of Object.entries(report.summary ?? {})) {
    lines.push(`| ${name} | ${line.cases} | ${line.equal} | ${line.stricter} | ${line.morePermissive} |`);
    for (const key of Object.keys(total) as Array<keyof typeof total>) total[key] += line[key];
  }
  lines.push(`| **all** | ${total.cases} | ${total.equal} | ${total.stricter} | ${total.morePermissive} |`, "", "| Stricter because | Spellings | For example |", "|---|---:|---|");
  for (const [cause, count] of Object.entries(report.causes ?? {}).sort((a, b) => b[1] - a[1])) {
    lines.push(`| ${cause} | ${count} | ${(report.examples[cause] ?? []).slice(0, 2).map((example) => `\`${example}\``).join(", ")} |`);
  }
  lines.push("", `Distinct: ${JSON.stringify(report.distinct)}`, "", `Refusals per gate, whole-list runs: ${JSON.stringify(report.gateRefusals)}`);
  lines.push("", `Rewritten shell calls: ${report.rewrites}`, "", "Controls refused:", ...Object.entries(report.controls ?? {}).map(([at, cause]) => `- ${at}: ${cause}`));
  realFs.writeFileSync(file, `${lines.join("\n")}\n`);
});
