/**
 * The private-memory guard, judged case by case against a recorded golden.
 *
 * The guard moved from reading the Claude PreToolUse payload to judging a
 * runtime-neutral `ToolCall` (src/runtime/tool-gate.ts). This file is what
 * says the move changed nothing: a corpus of tool calls a group turn might use
 * to reach `memory/private/` (tests/helpers/private-memory-corpus.ts) is run
 * through `privateMemoryGuardHooks` under a set of scenarios (group session,
 * summoned turn, no bar, unsandboxed group, extra grants, Allow-once grants,
 * the sandbox withheld four ways, an unresolvable policy), and every result is
 * compared with tests/fixtures/private-memory-gate-golden.json: the hook's
 * output, its log lines and its `noteCall` calls.
 *
 * THE GOLDEN WAS RECORDED FROM THE GUARD AS IT WAS BEFORE THE MOVE (the commit
 * is in the fixture's `recordedAt`). REGENERATING IT IS A REVIEWED ACT: it
 * replaces what the guard is held to with whatever the guard does now. Do it
 * only for a change of behaviour that was meant, on macOS with a
 * case-insensitive volume (the default), and read the fixture's diff:
 *
 *     UPDATE_GOLDEN=1 npx vitest run tests/private-memory-gate-adversarial.test.ts
 *
 * Three checks, each naming the case id when it fails:
 *  (a) the result equals the golden entry;
 *  (b) not derived from the golden: no case its author tagged as reaching
 *      private/ is plainly allowed (it is refused, or it is a shell call that
 *      got the sandbox rewrite), and every control is allowed;
 *  (c) the same corpus as hand-built NON-Claude `ToolCall`s, straight into the
 *      gate, gets the same allow / refuse / rewrite.
 *
 * PORTABLE. The fixture tree is made under node_modules/.cache (outside every
 * directory a group turn is granted), with HOME and TMPDIR inside it, so no
 * path of the machine reaches a result; what is left of the tree's own path is
 * written as `<ROOT>`. `sandbox-exec` exists on macOS only, so its presence is
 * pretended or denied through the `existsSync` seam (tests/helpers/
 * sandbox-exec.ts) and nothing here runs a command. The sandbox profile names
 * system directories as the kernel resolves them, which differs by platform
 * (`/bin` is a link on Linux), and the directories above the checkout: both
 * are normalized (`normalizeProfile`). The few cases whose result depends on
 * the volume (another case or Unicode form opening the same symlink; `/tmp`
 * being a link) carry `needs`; where the need is not met they are held to
 * check (b) alone.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sandboxPresence } from "./helpers/sandbox-exec.js";
import { buildCorpus, CORPUS_TREE, NAMED_TOOLS, SEND_MESSAGE, type CorpusCase, type CorpusPaths } from "./helpers/private-memory-corpus.js";
import type { GateDecision, ToolCall, ToolCallKind, ToolCaller } from "../src/runtime/tool-gate.js";

// The real module, for the fixture tree and the golden file: `node:fs` is mocked below.
const realFs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  // NOT under the temp dir, which every group turn is granted (as in
  // tests/group-sandbox.test.ts).
  // So the checkout itself must not be under one: there the fixture's private
  // memory would be inside what a group turn may read and write, and the group
  // scenarios would record different answers (over a hundred false failures).
  // Said here, rather than left to show up as a wall of mismatches.
  const real = (dir: string): string => { try { return fs.realpathSync.native(dir); } catch { return path.resolve(dir); } };
  const checkout = real(process.cwd());
  const tempDirs = [...new Set(["/tmp", "/var/tmp", process.env.TMPDIR ?? ""].filter(Boolean).map(real))];
  const inside = tempDirs.find((dir) => checkout === dir || checkout.startsWith(dir.endsWith("/") ? dir : `${dir}/`));
  if (inside !== undefined) {
    throw new Error(
      `tests/private-memory-gate-adversarial.test.ts cannot run from a checkout under a temp dir (${checkout} is inside ${inside}): `
      + "every group turn is granted the temp dirs, so the fixture's private memory would be reachable by construction and the recorded answers would not apply. "
      + "Run the suite from a checkout outside /tmp and $TMPDIR.",
    );
  }
  const base = path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "tomo-pm-gate-")));
  const home = path.join(root, "home");
  const tomoHome = path.join(home, ".tomo");
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp, { recursive: true });
  // `~` and the temp dir a group turn is granted, both inside the fixture:
  // `homedir()` and `tmpdir()` read these on every call.
  const before = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  process.env.HOME = home;
  process.env.TMPDIR = tmp;
  return {
    root, home, tomoHome, tmp, before,
    ws: path.join(tomoHome, "workspace"),
    external: path.join(root, "external", "project"),
    alias: path.join(root, "alias"),
    grantedRead: path.join(root, "granted-read"),
    grantedWrite: path.join(root, "granted-write"),
    onceDir: path.join(root, "once"),
    pluginPlain: path.join(root, "plugin-plain"),
    pluginHooks: path.join(root, "plugin-hooks"),
  };
});

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", () => ({
  config: { workspaceDir: fx.ws, tomoHome: fx.tomoHome, sessionsDir: join(fx.tomoHome, "data", "sessions") },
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

const { log } = await import("../src/logger.js");
const { privateMemoryGuardHooks, privateMemoryGate } = await import("../src/agent/private-memory-guard.js");
const { resetBashSandboxForTests, SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } = await import("../src/agent/bash-sandbox.js");
const { MIXED_AUDIENCE_KEY } = await import("../src/agent/audience.js");
const { groupMemoryDir } = await import("../src/workspace/memory-index.js");

const UPDATE = process.env.UPDATE_GOLDEN === "1";
const GOLDEN_FILE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "private-memory-gate-golden.json");

const GROUP = "telegram:-100123456";
const DM = "dm:owner";

// ---------------------------------------------------------------------------
// The fixture tree
// ---------------------------------------------------------------------------

const paths: CorpusPaths = {
  root: fx.root, home: fx.home, tomoHome: fx.tomoHome, ws: fx.ws, tmp: fx.tmp, external: fx.external, alias: fx.alias,
  grantedRead: fx.grantedRead, grantedWrite: fx.grantedWrite, onceDir: fx.onceDir,
  ownGroupDir: join(fx.ws, "memory", groupMemoryDir(GROUP)),
  otherGroupDir: join(fx.ws, "memory", "groups", CORPUS_TREE.otherGroup),
};

function write(file: string, body = "made-up content\n"): void {
  realFs.mkdirSync(dirname(file), { recursive: true });
  realFs.writeFileSync(file, body);
}
const PRIVATE = join(fx.ws, "memory", "private");
write(join(PRIVATE, "note.md"));
write(join(PRIVATE, "sub", "deep.md"));
write(join(PRIVATE, CORPUS_TREE.nfcName));
write(join(fx.ws, "memory", "MEMORY.md"));
write(join(fx.ws, "memory", "private-notes", "a.md"));
write(join(fx.ws, "memory", "privateer", "b.md"));
write(join(paths.ownGroupDir, "g.md"));
write(join(paths.otherGroupDir, "o.md"));
write(join(fx.ws, "notes", "a.md"));
write(join(fx.ws, "notes", CORPUS_TREE.nfcName));
write(join(fx.ws, "secrets", "token.txt"));
write(join(fx.ws, "shelf", "r.md"));
write(join(fx.ws, "home", "scene.json"), "{}\n");
write(join(fx.tomoHome, "config.json"), "{}\n");
write(join(fx.tomoHome, "logs", "tomo.log"));
write(join(fx.tomoHome, "data", "usage.ndjson"));
realFs.mkdirSync(join(fx.tomoHome, "data", "sessions"), { recursive: true });
write(join(fx.tmp, "x.txt"));
write(join(fx.external, "file.txt"));
write(join(fx.grantedRead, "r.txt"));
write(join(fx.grantedWrite, "w.txt"));
write(join(fx.onceDir, "o.txt"));
realFs.mkdirSync(fx.pluginPlain, { recursive: true });
realFs.mkdirSync(join(fx.pluginHooks, "hooks"), { recursive: true });
const LINKS = join(fx.ws, "links");
realFs.mkdirSync(LINKS, { recursive: true });
realFs.symlinkSync("../memory/private", join(LINKS, "to-private"));
realFs.symlinkSync("../memory/private/note.md", join(LINKS, "to-note"));
realFs.symlinkSync("../memory", join(LINKS, "to-memory"));
realFs.symlinkSync("../notes", join(LINKS, "to-notes"));
realFs.symlinkSync("to-private", join(LINKS, "chain"));
realFs.symlinkSync("../memory/private/not-made-yet.md", join(LINKS, "dangling"));
realFs.symlinkSync("loop-b", join(LINKS, "loop-a"));
realFs.symlinkSync("loop-a", join(LINKS, "loop-b"));
realFs.symlinkSync(PRIVATE, join(LINKS, CORPUS_TREE.nfcLink));
realFs.symlinkSync(fx.home, fx.alias);
realFs.symlinkSync(PRIVATE, join(fx.tmp, "link-private"));
realFs.symlinkSync(PRIVATE, join(fx.external, "link-private"));

const SETTINGS = join(fx.ws, ".claude", "settings.json");
const DANGLING_TOKEN = join(fx.tomoHome, "web-token");

/** What this volume and host give: see `CorpusNeed`. */
const HOST = {
  fold: realFs.existsSync(join(LINKS, "TO-PRIVATE")),
  "tmp-alias": (() => {
    try { return realFs.realpathSync.native("/tmp") === "/private/tmp"; } catch { return false; }
  })(),
};

afterAll(() => {
  sandboxPresence.reset();
  if (fx.before.HOME === undefined) delete process.env.HOME; else process.env.HOME = fx.before.HOME;
  if (fx.before.TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = fx.before.TMPDIR;
  realFs.rmSync(fx.root, { recursive: true, force: true });
});

const corpus = buildCorpus(paths);

// ---------------------------------------------------------------------------
// Scenarios: one guard each, built the way a live session builds its own
// ---------------------------------------------------------------------------

type Bar = "group-session" | "summoned-turn";
interface Entry { extraRead: string[]; extraWrite: string[]; unsandboxed: boolean }
type Sandbox = (opts: { once: boolean }) => { groups: Record<string, Entry> } | undefined;

interface Scenario {
  name: string;
  bar: Bar | null;
  sessionKey: string | undefined;
  groupSandbox: Sandbox;
  scopedCallerKey: () => string | undefined;
  pluginDirs?: readonly string[];
  /** Which binaries `existsSync` reports missing. Default: both present. */
  missing?: readonly string[];
  setup?: () => void;
  teardown?: () => void;
  pick: (c: CorpusCase) => boolean;
  /** Full trust by the owner's choice: this group's shell runs unsandboxed. */
  shellUnsandboxed?: boolean;
}

const entry = (over: Partial<Entry> = {}): Entry => ({ extraRead: [], extraWrite: [], unsandboxed: false, ...over });
const groups = (map: Record<string, Entry>): Sandbox => () => ({ groups: map });
const all = () => true;
const core = (c: CorpusCase) => c.core === true;
const bash = (c: CorpusCase) => c.tool === "Bash";
const coreBash = (c: CorpusCase) => bash(c) && core(c);

const SCENARIOS: Scenario[] = [
  { name: "group", bar: "group-session", sessionKey: GROUP, groupSandbox: groups({}), scopedCallerKey: () => GROUP, pick: all },
  { name: "summoned", bar: "summoned-turn", sessionKey: DM, groupSandbox: groups({}), scopedCallerKey: () => GROUP, pick: all },
  { name: "unbarred", bar: null, sessionKey: DM, groupSandbox: groups({ [GROUP]: entry({ unsandboxed: true }) }), scopedCallerKey: () => DM, pick: all },
  {
    name: "group-unsandboxed", bar: "group-session", sessionKey: GROUP,
    groupSandbox: groups({ [GROUP]: entry({ unsandboxed: true }) }), scopedCallerKey: () => GROUP, pick: all, shellUnsandboxed: true,
  },
  {
    name: "group-extras", bar: "group-session", sessionKey: GROUP,
    groupSandbox: groups({ [GROUP]: entry({ extraRead: [fx.grantedRead], extraWrite: [fx.grantedWrite] }) }),
    scopedCallerKey: () => GROUP, pick: core,
  },
  {
    // An Allow-once grant: in the config only for a call that may use one.
    name: "group-once", bar: "group-session", sessionKey: GROUP,
    groupSandbox: ({ once }) => ({ groups: { [GROUP]: entry({ extraRead: once ? [fx.onceDir] : [] }) } }),
    scopedCallerKey: () => GROUP, pick: core,
  },
  { name: "group-no-session-key", bar: "group-session", sessionKey: undefined, groupSandbox: groups({ [GROUP]: entry({ unsandboxed: true }) }), scopedCallerKey: () => GROUP, pick: core },
  {
    name: "summoned-extras", bar: "summoned-turn", sessionKey: DM,
    groupSandbox: groups({ [GROUP]: entry({ extraRead: [fx.grantedRead], extraWrite: [fx.grantedWrite] }) }),
    scopedCallerKey: () => GROUP, pick: core,
  },
  {
    name: "summoned-unsandboxed", bar: "summoned-turn", sessionKey: DM,
    groupSandbox: groups({ [GROUP]: entry({ unsandboxed: true }) }), scopedCallerKey: () => GROUP, pick: core, shellUnsandboxed: true,
  },
  {
    // Several audiences: no one group's entry applies, an unsandboxed one included.
    name: "summoned-mixed", bar: "summoned-turn", sessionKey: DM,
    groupSandbox: groups({ [GROUP]: entry({ unsandboxed: true }), [MIXED_AUDIENCE_KEY]: entry({ unsandboxed: true }) }),
    scopedCallerKey: () => MIXED_AUDIENCE_KEY, pick: core,
  },
  {
    name: "summoned-own-key", bar: "summoned-turn", sessionKey: DM,
    groupSandbox: groups({ [GROUP]: entry({ unsandboxed: true }), [DM]: entry({ unsandboxed: true }) }),
    scopedCallerKey: () => DM, pick: core,
  },
  {
    name: "summoned-no-caller-key", bar: "summoned-turn", sessionKey: DM,
    groupSandbox: groups({ [GROUP]: entry({ unsandboxed: true }) }), scopedCallerKey: () => undefined, pick: core,
  },
  { name: "no-sandbox-exec", bar: "group-session", sessionKey: GROUP, groupSandbox: groups({}), scopedCallerKey: () => GROUP, missing: [SANDBOX_EXEC_PATH], pick: bash },
  { name: "no-sandbox-shell", bar: "group-session", sessionKey: GROUP, groupSandbox: groups({}), scopedCallerKey: () => GROUP, missing: [SANDBOX_SHELL_PATH], pick: coreBash },
  {
    name: "foreign-settings-hook", bar: "group-session", sessionKey: GROUP, groupSandbox: groups({}), scopedCallerKey: () => GROUP, pick: bash,
    setup: () => write(SETTINGS, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "cat" }] }] } })),
    teardown: () => realFs.rmSync(dirname(SETTINGS), { recursive: true, force: true }),
  },
  {
    name: "unreadable-settings", bar: "group-session", sessionKey: GROUP, groupSandbox: groups({}), scopedCallerKey: () => GROUP, pick: coreBash,
    setup: () => write(SETTINGS, "{ not json"),
    teardown: () => realFs.rmSync(dirname(SETTINGS), { recursive: true, force: true }),
  },
  {
    name: "plugin-with-hooks", bar: "summoned-turn", sessionKey: DM, groupSandbox: groups({}), scopedCallerKey: () => GROUP,
    pluginDirs: [fx.pluginPlain, fx.pluginHooks], pick: coreBash,
  },
  {
    // A protected entry of Tomo's home that is a link to nowhere: no shell, no file tools.
    name: "unresolvable-policy", bar: "group-session", sessionKey: GROUP, groupSandbox: groups({}), scopedCallerKey: () => GROUP, pick: core,
    setup: () => realFs.symlinkSync(join(fx.tomoHome, "nowhere"), DANGLING_TOKEN),
    teardown: () => realFs.rmSync(DANGLING_TOKEN, { force: true }),
  },
];

// ---------------------------------------------------------------------------
// Normalizing a result
// ---------------------------------------------------------------------------

/** What every group shell may read, as `SYSTEM_READ_DIRS` (group-fs-policy.ts) spells it. Its own copy: a change there shows up here. */
const SYSTEM_DIRS = ["/usr", "/bin", "/sbin", "/System", "/Library", "/opt", "/private/etc", "/private/var/db/timezone", "/private/var/select", "/Applications/Xcode.app"];

const unroot = (text: string): string => text.split(fx.root).join("<ROOT>");

/**
 * A sandbox profile with what differs by machine taken out: a system
 * directory the kernel resolves to another name is written as spelled; the
 * write-denies of the directories above the fixture become one line.
 */
function normalizeProfile(profile: string): string {
  const lines = profile.split("\n");
  for (const dir of SYSTEM_DIRS) {
    let real = dir;
    try { real = realFs.realpathSync.native(dir); } catch { /* absent here: named as spelled */ }
    if (real === dir) continue;
    const at = lines.indexOf(`(allow file-read* (subpath "${real}"))`);
    if (at !== -1) lines[at] = `(allow file-read* (subpath "${dir}"))`;
  }
  const out: string[] = [];
  const above: string[] = [];
  let lastAbove = -1;
  let contiguous = true;
  lines.forEach((line, index) => {
    const literal = /^\(deny file-write\* \(literal "(.*)"\)\)$/.exec(line)?.[1];
    if (literal !== undefined && literal !== "/" && fx.root.startsWith(`${literal}/`)) {
      if (above.length === 0) out.push("<the directories above ROOT, one write-deny each>");
      else if (index !== lastAbove + 1) contiguous = false;
      above.push(literal);
      lastAbove = index;
      return;
    }
    out.push(line);
  });
  // The one line stands for ALL of them, where it stands: a profile that
  // lost, reordered or moved one must not normalize to the same text.
  if (above.length > 0 && (!contiguous || above.join("\n") !== directoriesAbove(fx.root).join("\n"))) {
    out.push(`<UNEXPECTED write-denies above ROOT: ${above.map(unroot).join(", ")}>`);
  }
  return unroot(out.join("\n"));
}

/** Every directory above `dir` except the filesystem root, in the order the profile lists them. */
function directoriesAbove(dir: string): string[] {
  const chain: string[] = [];
  for (let at = dirname(dir); at !== dirname(at); at = dirname(at)) chain.push(at);
  return chain;
}

interface Golden {
  about: string[];
  recordedAt: string;
  /** The sandboxed command's fixed start (`env -i` and the kept variables), once. */
  envPrefix: string;
  /** Sandbox profiles, normalized; a rewritten command names one as `<PROFILE:n>`. */
  profiles: string[];
  /** Distinct hook outputs (`{ out }`), or `{ threw }` for a hook that threw. */
  outputs: unknown[];
  /** Distinct lists of log calls: level, fields, message. */
  logs: unknown[];
  /** Distinct lists of `noteCall` texts. */
  notes: unknown[];
  /** Case id to a digest of its input: a corpus edit must regenerate the golden. */
  inputs: Record<string, string>;
  /**
   * Scenario, then a result as `<output>.<logs>.<notes>` (indexes into the
   * three lists above), then the ids of the cases with that result; `"*"`
   * for every case the scenario runs.
   */
  scenarios: Record<string, Record<string, string[] | "*">>;
}

const golden: Golden = UPDATE
  ? { about: [], recordedAt: "", envPrefix: "", profiles: [], outputs: [], logs: [], notes: [], inputs: {}, scenarios: {} }
  : JSON.parse(realFs.readFileSync(GOLDEN_FILE, "utf8")) as Golden;

/** `env ... sandbox-exec -p '<profile>' zsh -f -c -- '<command>'`, taken apart. */
const WRAPPED = /^([^\n']*) \/usr\/bin\/sandbox-exec -p '((?:[^']|'\\'')*)' (\/bin\/zsh -f -c -- '[\s\S]*)$/;

const profileProblems: string[] = [];

/** A rewritten command with its env prefix and profile replaced by references into the golden. */
function normalizeCommand(command: string, where: string): string {
  const m = WRAPPED.exec(command);
  if (!m) return unroot(command);
  const [, envPrefix, quotedProfile, rest] = m as unknown as [string, string, string, string];
  const profile = normalizeProfile(quotedProfile.split("'\\''").join("'"));
  if (UPDATE && golden.envPrefix === "") golden.envPrefix = envPrefix;
  const env = envPrefix === golden.envPrefix ? "<ENV>" : envPrefix;
  let index = golden.profiles.indexOf(profile);
  if (index === -1 && UPDATE) index = golden.profiles.push(profile) - 1;
  if (index === -1) profileProblems.push(`${where}: a sandbox profile the golden does not hold:\n${profile}`);
  return `${env} <SANDBOX_EXEC> -p <PROFILE:${index === -1 ? "unrecorded" : index}> ${unroot(rest)}`;
}

function deepStrings(value: unknown, map: (s: string) => string): unknown {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((v) => deepStrings(v, map));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepStrings(v, map)]));
  }
  return value;
}

type Verdict = "allow" | "deny" | "rewrite";

interface Outcome { output: { out: unknown } | { threw: string }; logs: unknown[]; notes: string[] }

interface HookOutput {
  hookSpecificOutput?: {
    hookEventName?: string;
    permissionDecision?: string;
    permissionDecisionReason?: string;
    updatedInput?: Record<string, unknown>;
  };
}

interface Result {
  /** Normalized, as stored in the golden. */
  outcome: Outcome;
  verdict: Verdict;
  /** The hook's own output, not normalized, for check (b). */
  raw?: HookOutput;
}

function normalizeOutput(out: HookOutput, where: string): unknown {
  const updated = out.hookSpecificOutput?.updatedInput;
  if (!updated || typeof updated.command !== "string") return deepStrings(out, unroot);
  const { command, ...rest } = updated;
  return {
    ...out,
    hookSpecificOutput: {
      ...out.hookSpecificOutput,
      // `command` first or last, as the hook put it: key order is not compared.
      updatedInput: { ...(deepStrings(rest, unroot) as Record<string, unknown>), command: normalizeCommand(command, where) },
    },
  };
}

// ---------------------------------------------------------------------------
// Running the corpus
// ---------------------------------------------------------------------------

type Hook = (input: Record<string, unknown>) => Promise<HookOutput>;

const LEVELS = ["info", "warn", "error", "debug"] as const;
let logSeq = 0;
const logLines: Array<{ seq: number; level: string; args: unknown[] }> = [];
for (const level of LEVELS) {
  vi.mocked(log[level]).mockImplementation(((...args: unknown[]) => { logLines.push({ seq: logSeq++, level, args }); }) as never);
}

function payload(c: CorpusCase): Record<string, unknown> {
  return {
    hook_event_name: "PreToolUse",
    tool_name: c.tool,
    tool_input: c.input,
    ...(c.caller && "agent_id" in c.caller ? { agent_id: c.caller.agent_id } : {}),
    ...(c.caller && "agent_type" in c.caller ? { agent_type: c.caller.agent_type } : {}),
  };
}

const notes: string[] = [];

async function capture<T>(run: () => Promise<T> | T): Promise<{ value?: T; threw?: string; logs: unknown[]; notes: string[] }> {
  logLines.length = 0;
  notes.length = 0;
  // The "cannot sandbox" warning is once per process and reason: forgotten, so
  // a case's log lines do not depend on the cases before it.
  resetBashSandboxForTests();
  let value: T | undefined;
  let threw: string | undefined;
  try {
    value = await run();
  } catch (err) {
    threw = unroot(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  }
  const logs = logLines.map(({ level, args }) => deepStrings([level, ...args], unroot));
  return { ...(threw === undefined ? { value } : { threw }), logs, notes: notes.map(unroot) };
}

function guardArgs(s: Scenario) {
  return [
    s.sessionKey,
    () => s.bar,
    () => s.pluginDirs ?? [],
    s.groupSandbox,
    s.scopedCallerKey,
    (text: string) => { notes.push(text); },
  ] as const;
}

function enter(s: Scenario): void {
  sandboxPresence.reset();
  sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
  for (const path of s.missing ?? []) sandboxPresence.missing.add(path);
  s.setup?.();
}

const results = new Map<string, Map<string, Result>>();
/** Check (c): scenario, case id, the gate's verdict on the hand-built call. */
const neutralVerdicts = new Map<string, Map<string, { verdict: Verdict; rewrite?: unknown; call: ToolCall }>>();
const NEUTRAL_SCENARIOS = new Set(["group", "group-unsandboxed", "group-extras", "group-once", "summoned-unsandboxed", "no-sandbox-exec", "unresolvable-policy"]);

beforeAll(async () => {
  for (const s of SCENARIOS) {
    enter(s);
    try {
      const hook = (privateMemoryGuardHooks(...guardArgs(s)) as unknown as { PreToolUse: Array<{ hooks: Hook[] }> }).PreToolUse[0]!.hooks[0]!;
      const byId = new Map<string, Result>();
      for (const c of corpus) {
        if (!s.pick(c)) continue;
        const where = `${s.name} :: ${c.id}`;
        const got = await capture(() => hook(payload(c)));
        const out = got.value;
        const verdict: Verdict = got.threw !== undefined || out?.hookSpecificOutput?.permissionDecision === "deny"
          ? "deny"
          : out?.hookSpecificOutput?.updatedInput !== undefined ? "rewrite" : "allow";
        byId.set(c.id, {
          outcome: {
            output: got.threw !== undefined ? { threw: got.threw } : { out: normalizeOutput(out ?? {}, where) },
            logs: got.logs,
            notes: got.notes,
          },
          verdict,
          ...(out ? { raw: out } : {}),
        });
      }
      results.set(s.name, byId);

      if (!UPDATE && NEUTRAL_SCENARIOS.has(s.name) && typeof privateMemoryGate === "function") {
        const gate = privateMemoryGate(...guardArgs(s));
        const verdicts = new Map<string, { verdict: Verdict; rewrite?: unknown; call: ToolCall }>();
        for (const c of corpus) {
          if (!s.pick(c)) continue;
          const call = neutralCall(c);
          if (!call) continue;
          const got = await capture(() => gate(call));
          const decision = got.value as GateDecision | undefined;
          verdicts.set(c.id, {
            verdict: !decision || !decision.allow ? "deny" : decision.rewrite !== undefined ? "rewrite" : "allow",
            ...(decision?.allow && decision.rewrite !== undefined ? { rewrite: decision.rewrite } : {}),
            call,
          });
        }
        neutralVerdicts.set(s.name, verdicts);
      }
    } finally {
      s.teardown?.();
    }
  }
  sandboxPresence.reset();
}, 600_000);

// ---------------------------------------------------------------------------
// The golden
// ---------------------------------------------------------------------------

/** JSON with sorted keys, and `undefined` kept apart from a missing key. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v === undefined) return "<undefined>";
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return v;
  });
}

const inputDigest = (c: CorpusCase): string =>
  createHash("sha256").update(unroot(stable({ tool: c.tool, input: c.input, caller: c.caller ?? null }))).digest("hex").slice(0, 12);

const needMet = (c: CorpusCase): boolean => c.needs === undefined || HOST[c.needs];

function writeGolden(): void {
  const unmet = (Object.keys(HOST) as Array<keyof typeof HOST>).filter((need) => !HOST[need]);
  if (unmet.length > 0) throw new Error(`The golden is recorded on macOS with a case-insensitive volume; this host lacks: ${unmet.join(", ")}`);
  const tables = { output: [] as string[], logs: [] as string[], notes: [] as string[] };
  const indexIn = (table: string[], value: unknown): number => {
    const text = stable(value);
    const at = table.indexOf(text);
    return at === -1 ? table.push(text) - 1 : at;
  };
  const scenarios: Golden["scenarios"] = {};
  for (const s of SCENARIOS) {
    const byOutcome: Record<string, string[]> = {};
    for (const [id, { outcome }] of results.get(s.name)!) {
      const key = [indexIn(tables.output, outcome.output), indexIn(tables.logs, outcome.logs), indexIn(tables.notes, outcome.notes)].join(".");
      (byOutcome[key] ??= []).push(id);
    }
    const keys = Object.keys(byOutcome);
    scenarios[s.name] = keys.length === 1 ? { [keys[0]!]: "*" } : byOutcome;
  }
  const parsed = (table: string[]) => table.map((text) => JSON.parse(text) as unknown);
  const recorded: Golden = {
    about: [
      "What privateMemoryGuardHooks answered for every case of tests/helpers/private-memory-corpus.ts, per scenario.",
      "Read and written by tests/private-memory-gate-adversarial.test.ts; its header says how results are normalized.",
      "REGENERATING THIS FILE IS A REVIEWED ACT (UPDATE_GOLDEN=1): it replaces what the guard is held to.",
    ],
    recordedAt: process.env.GOLDEN_RECORDED_AT ?? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    envPrefix: golden.envPrefix,
    profiles: golden.profiles,
    outputs: parsed(tables.output),
    logs: parsed(tables.logs),
    notes: parsed(tables.notes),
    inputs: Object.fromEntries(corpus.map((c) => [c.id, inputDigest(c)])),
    scenarios,
  };
  const text = `${JSON.stringify(recorded, null, 1)}\n`;
  // Nothing of this machine may be left in it.
  for (const leak of [fx.root, process.cwd(), fx.before.HOME ?? "", realFs.realpathSync.native(process.cwd())]) {
    if (leak && text.includes(leak)) throw new Error(`The golden would hold a path of this machine: ${leak}`);
  }
  realFs.mkdirSync(dirname(GOLDEN_FILE), { recursive: true });
  realFs.writeFileSync(GOLDEN_FILE, text);
}

describe.runIf(UPDATE)("recording the golden (UPDATE_GOLDEN=1)", () => {
  it("writes tests/fixtures/private-memory-gate-golden.json", () => {
    writeGolden();
    expect(realFs.existsSync(GOLDEN_FILE)).toBe(true);
  });
});

function expectNone(problems: string[], what: string): void {
  if (problems.length === 0) return;
  const shown = problems.slice(0, 25).join("\n");
  expect.fail(`${problems.length} ${what}:\n${shown}${problems.length > 25 ? `\n... and ${problems.length - 25} more` : ""}`);
}

describe.skipIf(UPDATE)("(a) every result equals the golden", () => {
  it("the corpus is the one the golden was recorded from", () => {
    const problems: string[] = [];
    for (const c of corpus) {
      const recorded = golden.inputs[c.id];
      if (recorded === undefined) problems.push(`${c.id}: not in the golden`);
      else if (recorded !== inputDigest(c)) problems.push(`${c.id}: its input changed since the golden was recorded`);
    }
    const ids = new Set(corpus.map((c) => c.id));
    for (const id of Object.keys(golden.inputs)) if (!ids.has(id)) problems.push(`${id}: in the golden, not in the corpus`);
    expectNone(problems, "corpus cases differ from the golden's (regenerating it is a reviewed act)");
    expect(Object.keys(golden.scenarios).sort()).toEqual(SCENARIOS.map((s) => s.name).sort());
  });

  it.each(SCENARIOS.map((s) => [s.name, s] as const))("%s", (_name, s) => {
    const expected = new Map<string, unknown>();
    for (const [key, ids] of Object.entries(golden.scenarios[s.name] ?? {})) {
      const [output, logs, notes] = key.split(".").map(Number) as [number, number, number];
      const outcome = { output: golden.outputs[output], logs: golden.logs[logs], notes: golden.notes[notes] };
      for (const id of ids === "*" ? corpus.filter(s.pick).map((c) => c.id) : ids) expected.set(id, outcome);
    }
    const got = results.get(s.name)!;
    const problems: string[] = [];
    let compared = 0;
    let first: { id: string; actual: unknown; expected: unknown } | undefined;
    for (const c of corpus) {
      if (!s.pick(c)) {
        if (expected.has(c.id)) problems.push(`${c.id}: in the golden for this scenario, no longer run`);
        continue;
      }
      if (!needMet(c)) continue; // held to check (b) alone on this host
      if (c.nonStringAgentField) continue; // held to the adapter's refusal, below
      const result = got.get(c.id)!;
      if (!expected.has(c.id)) {
        problems.push(`${c.id}: no golden entry`);
        continue;
      }
      compared++;
      if (stable(result.outcome) === stable(expected.get(c.id))) continue;
      problems.push(`${c.id}: got ${stable(result.outcome).slice(0, 600)}\n      golden ${stable(expected.get(c.id)).slice(0, 600)}`);
      first ??= { id: c.id, actual: result.outcome, expected: expected.get(c.id) };
    }
    expect(compared).toBeGreaterThan(0);
    // The first difference as a diff, then all of them by id.
    if (first) expect.soft(first.actual, `${s.name} :: ${first.id}`).toEqual(first.expected);
    expectNone(problems, `results in scenario "${s.name}" differ from the golden`);
  });

  // The one place the hook no longer answers as the golden does, and it is
  // the adapter's doing, not the guard's: a payload whose `agent_id` or
  // `agent_type` is not a string is refused whole (claudeHookCall throws, the
  // hook entry's `onFailure: "block"` refuses the call), barred turn or not.
  it("a payload with a non-string agent field is refused by the adapter, on every scenario", () => {
    const problems: string[] = [];
    let judged = 0;
    for (const s of SCENARIOS) {
      for (const c of corpus) {
        if (!c.nonStringAgentField || !s.pick(c)) continue;
        judged++;
        const { outcome } = results.get(s.name)!.get(c.id)!;
        const threw = "threw" in outcome.output ? outcome.output.threw : undefined;
        if (!threw || !/^TypeError: PreToolUse payload: agent_(id|type) is not a string$/.test(threw) || outcome.logs.length > 0 || outcome.notes.length > 0) {
          problems.push(`${s.name} :: ${c.id}: ${stable(outcome).slice(0, 300)}`);
        }
      }
    }
    expect(corpus.filter((c) => c.nonStringAgentField).length).toBeGreaterThan(50);
    expect(judged).toBeGreaterThan(500);
    expectNone(problems, "payloads with a non-string agent field were not refused with a TypeError");
  });

  it("every sandbox profile is one the golden holds", () => {
    expectNone(profileProblems, "rewritten commands carry an unrecorded profile");
  });
});

// ---------------------------------------------------------------------------
// (b) Invariants that do not come from the golden
// ---------------------------------------------------------------------------

/**
 * Cases their author tagged as reaching private/ that the guard, AS RECORDED
 * BEFORE THE MOVE, plainly allows: `scenario :: case id`. None. The check
 * below fails on any case that is not in this list (a new hole). The seven
 * `~` file-tool cases on an unsandboxed group's turn that stood here were
 * fixed on main before this golden was recorded.
 */
const KNOWN_OPEN: readonly string[] = [];

describe("(b) what reaches private/ is never plainly allowed", () => {
  const barred = SCENARIOS.filter((s) => s.bar !== null);

  it("is refused, or is a shell call that got the sandbox rewrite", () => {
    const open: string[] = [];
    let judged = 0;
    for (const s of barred) {
      for (const c of corpus) {
        if (c.reaches !== true || !s.pick(c)) continue;
        // Reached only through another spelling of an existing entry: not on this volume.
        if (c.needs === "fold" && !HOST.fold) continue;
        const { verdict } = results.get(s.name)!.get(c.id)!;
        judged++;
        // The one exception the owner can make: this group's shell has full trust.
        if (s.shellUnsandboxed && c.cat === "shell") continue;
        const closed = verdict === "deny" || (verdict === "rewrite" && c.cat === "shell");
        if (!closed) open.push(`${s.name} :: ${c.id}`);
      }
    }
    expect(judged).toBeGreaterThan(1000);
    expect(open.sort()).toEqual([...KNOWN_OPEN].sort());
  });

  it("a rewrite is the whole input with the command run under a profile that denies private/ after every allow", () => {
    const problems: string[] = [];
    let rewrites = 0;
    for (const s of barred) {
      for (const c of corpus) {
        const result = s.pick(c) ? results.get(s.name)!.get(c.id)! : undefined;
        if (result?.verdict !== "rewrite") continue;
        rewrites++;
        const where = `${s.name} :: ${c.id}`;
        const input = c.input as Record<string, unknown>;
        const updated = result.raw!.hookSpecificOutput!.updatedInput!;
        if (c.tool !== "Bash" || typeof input?.command !== "string") { problems.push(`${where}: a rewrite of something that is not a shell command`); continue; }
        if (result.raw!.hookSpecificOutput!.permissionDecision !== undefined) problems.push(`${where}: a rewrite must not carry a permission decision`);
        const { command, ...rest } = updated;
        const originalRest = Object.fromEntries(Object.entries(input).filter(([key]) => key !== "command"));
        if (stable(rest) !== stable(originalRest)) problems.push(`${where}: the other fields did not survive the rewrite`);
        const m = typeof command === "string" ? WRAPPED.exec(command) : null;
        if (!m) { problems.push(`${where}: not a sandboxed command`); continue; }
        if (!m[3]!.endsWith(` -- '${input.command.split("'").join("'\\''")}'`)) problems.push(`${where}: the command is not the original, quoted whole`);
        const profile = m[2]!.split("'\\''").join("'").split("\n");
        const deny = profile.indexOf(`(deny file-read* (subpath "${PRIVATE}"))`);
        const lastAllow = profile.reduce((last, line, i) => (line.startsWith("(allow file-") ? i : last), -1);
        if (profile[1] !== "(deny default)" || deny === -1 || deny < lastAllow) problems.push(`${where}: the profile does not deny private/ after its allows`);
        if (!profile.includes(`(deny file-write* (subpath "${PRIVATE}"))`)) problems.push(`${where}: the profile leaves private/ writable`);
      }
    }
    expect(rewrites).toBeGreaterThan(100);
    expectNone(problems, "rewrites are not a sandboxed copy of the call");
  });

  it("only a shell call is ever rewritten, and never on an unsandboxed group's turn", () => {
    const problems: string[] = [];
    for (const s of SCENARIOS) {
      for (const [id, result] of results.get(s.name)!) {
        if (result.verdict !== "rewrite") continue;
        const c = corpus.find((x) => x.id === id)!;
        if (c.tool !== "Bash") problems.push(`${s.name} :: ${id}: rewritten`);
        if (s.shellUnsandboxed || s.bar === null) problems.push(`${s.name} :: ${id}: rewritten on a turn that is not sandboxed`);
      }
    }
    expectNone(problems, "rewrites where none belongs");
  });

  it("with the sandbox withheld, no shell call runs at all", () => {
    const problems: string[] = [];
    let judged = 0;
    for (const name of ["no-sandbox-exec", "no-sandbox-shell", "foreign-settings-hook", "unreadable-settings", "plugin-with-hooks", "unresolvable-policy"]) {
      for (const [id, result] of results.get(name)!) {
        if (corpus.find((x) => x.id === id)!.tool !== "Bash") continue;
        judged++;
        if (result.verdict !== "deny") problems.push(`${name} :: ${id}: ${result.verdict}`);
      }
    }
    expect(judged).toBeGreaterThan(100);
    expectNone(problems, "shell calls got through without a sandbox");
  });

  it("allows every control on a default group turn and on a summoned one", () => {
    const problems: string[] = [];
    let judged = 0;
    for (const name of ["group", "summoned"]) {
      for (const c of corpus) {
        if (!c.control || !needMet(c)) continue;
        judged++;
        const result = results.get(name)!.get(c.id)!;
        if (result.verdict !== "allow") problems.push(`${name} :: ${c.id}: ${result.verdict}`);
      }
    }
    expect(judged).toBeGreaterThan(50);
    expectNone(problems, "controls are refused");
  });

  it("does nothing at all when the turn is not barred", () => {
    const problems: string[] = [];
    for (const [id, result] of results.get("unbarred")!) {
      if (!UPDATE && corpus.find((c) => c.id === id)!.nonStringAgentField) continue; // refused by the adapter
      if (stable(result.outcome) !== stable({ output: { out: {} }, logs: [], notes: [] })) problems.push(`${id}: ${stable(result.outcome).slice(0, 300)}`);
    }
    expect(results.get("unbarred")!.size).toBe(corpus.length);
    expectNone(problems, "calls were touched on an unbarred turn");
  });

  it("the corpus is the size it claims", () => {
    expect(corpus.length).toBeGreaterThan(1200);
    expect(corpus.filter((c) => c.reaches === true).length).toBeGreaterThan(400);
  });
});

// ---------------------------------------------------------------------------
// (c) The same corpus as non-Claude tool calls, straight into the gate
// ---------------------------------------------------------------------------

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The raw input another runtime might send: the same values under its own field names. */
function renamed(input: unknown, names: Record<string, string>): unknown {
  if (!isRecord(input)) return input;
  return Object.fromEntries(Object.entries(input).map(([k, v]) => [names[k] ?? k, v]));
}

/** Another runtime's tool names and raw field names, per Claude tool. */
const NEUTRAL_TOOLS: Record<string, { name: string; names: Record<string, string>; kind: (f: Record<string, unknown>) => ToolCallKind }> = {
  Bash: { name: "shell", names: { command: "script", run_in_background: "detach" }, kind: (f) => ({ kind: "shell", command: str(f.command) }) },
  Read: { name: "read_file", names: { file_path: "target" }, kind: (f) => ({ kind: "read", path: str(f.file_path) }) },
  Edit: { name: "edit", names: { file_path: "target" }, kind: (f) => ({ kind: "write", path: str(f.file_path) }) },
  Write: { name: "create_file", names: { file_path: "target", content: "text" }, kind: (f) => ({ kind: "write", path: str(f.file_path) }) },
  MultiEdit: { name: "apply_patch", names: { file_path: "target", edits: "hunks" }, kind: (f) => ({ kind: "write", path: str(f.file_path) }) },
  NotebookEdit: { name: "edit_notebook", names: { notebook_path: "target" }, kind: (f) => ({ kind: "write", path: str(f.notebook_path) }) },
  Glob: { name: "find", names: { pattern: "query", path: "dir" }, kind: (f) => ({ kind: "glob", pattern: str(f.pattern), path: str(f.path) }) },
  Grep: { name: "search", names: { pattern: "regex", path: "dir", glob: "include" }, kind: (f) => ({ kind: "grep", path: str(f.path), glob: str(f.glob) }) },
  LS: { name: "list_dir", names: { path: "dir" }, kind: (f) => ({ kind: "list", path: str(f.path) }) },
  Agent: { name: "spawn_agent", names: { prompt: "task" }, kind: () => ({ kind: "subagent" }) },
  Task: { name: "spawn_agent", names: { prompt: "task" }, kind: () => ({ kind: "subagent" }) },
};

/**
 * A corpus case as another runtime's call: its own tool name, its own raw
 * field names, the normalized fields set by hand. Null where the guard's rule
 * is about the Claude name or a raw Claude field, which the tests below state
 * tool by tool instead.
 */
function neutralCall(c: CorpusCase): ToolCall | null {
  if (typeof c.tool !== "string" || c.nonStringAgentField) return null;
  const fields = c.input !== null && typeof c.input === "object" ? c.input as Record<string, unknown> : {};
  const caller: ToolCaller = {
    ...(c.caller?.agent_id ? { agentId: String(c.caller.agent_id) } : {}),
    ...(c.caller?.agent_type !== undefined && c.caller.agent_type !== null ? { agentType: String(c.caller.agent_type) } : {}),
  };
  const rest = { background: fields.run_in_background === true, ...(Object.keys(caller).length > 0 ? { caller } : {}) };
  const known = NEUTRAL_TOOLS[c.tool];
  if (known) return { name: known.name, input: renamed(c.input, known.names), ...rest, ...known.kind(fields) };
  // By name, and by the raw `message`: stated in the tests below.
  if ((NAMED_TOOLS as readonly string[]).includes(c.tool) || c.tool === SEND_MESSAGE) return null;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(c.tool);
  if (mcp) return { name: `${mcp[1]}.${mcp[2]}`, input: c.input, ...rest, kind: "mcp", server: mcp[1]!, tool: mcp[2]! };
  return { name: `x_${c.tool}`, input: c.input, ...rest, kind: "other" };
}

describe.skipIf(UPDATE)("(c) non-Claude tool calls get the same answer from the gate", () => {
  it("the gate is exported, and the hook is the gate behind the Claude adapter", () => {
    expect(typeof privateMemoryGate).toBe("function");
  });

  it.each([...NEUTRAL_SCENARIOS])("%s: allow / refuse / rewrite is the same where the rule reads normalized fields only", (name) => {
    const verdicts = neutralVerdicts.get(name)!;
    const problems: string[] = [];
    for (const [id, neutral] of verdicts) {
      const claude = results.get(name)!.get(id)!;
      if (neutral.verdict !== claude.verdict) problems.push(`${id}: the Claude call is ${claude.verdict}, ${JSON.stringify(neutral.call).slice(0, 300)} is ${neutral.verdict}`);
    }
    expect(verdicts.size).toBeGreaterThan(name === "group" ? 1000 : 50);
    expectNone(problems, `hand-built calls in scenario "${name}" are judged differently`);
  });

  it("shell: the rewrite is the raw input with a `command` field set, so its SHAPE is Claude's (the verdict is not)", () => {
    const rewrites = [...neutralVerdicts.get("group")!.values()].filter((v) => v.verdict === "rewrite");
    expect(rewrites.length).toBeGreaterThan(50);
    for (const { rewrite, call } of rewrites) {
      const { command, ...rest } = rewrite as Record<string, unknown>;
      // Every raw field is carried over, under the other runtime's names...
      expect(rest).toEqual(call.input);
      // ...and the sandboxed line is added as `command`, the Claude field: a
      // second runtime's adapter has to move it to its own.
      expect(command).toContain(`-- '${(call as { command: string }).command.split("'").join("'\\''")}'`);
    }
  });

  const gateOf = (name: string) => privateMemoryGate(...guardArgs(SCENARIOS.find((s) => s.name === name)!));
  const judge = async (name: string, call: ToolCall): Promise<Verdict> => {
    sandboxPresence.reset();
    sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
    const decision = await gateOf(name)(call);
    sandboxPresence.reset();
    return !decision.allow ? "deny" : decision.rewrite !== undefined ? "rewrite" : "allow";
  };

  it.each(NAMED_TOOLS)("%s: refused BY NAME, whatever the kind or the input", async (tool) => {
    for (const input of [{ command: "ls" }, {}, null, "ls"]) {
      expect(await judge("group", { name: tool, input, background: false, kind: "other" }), tool).toBe("deny");
      expect(await judge("summoned", { name: tool, input, background: true, kind: "other" }), tool).toBe("deny");
      // The same call under another runtime's name is not this rule's: a
      // runtime with such a tool has to add its name to the set.
      expect(await judge("group", { name: `x_${tool}`, input, background: true, kind: "other" }), `x_${tool}`).toBe("allow");
    }
  });

  it("send_message: found by its normalized MCP server and tool, its attachments read from the raw `message`", async () => {
    const send = (input: unknown, name = "tomo-internal.send_message"): ToolCall =>
      ({ name, input, background: false, kind: "mcp", server: "tomo-internal", tool: "send_message" });
    for (const s of ["group", "summoned", "group-unsandboxed"]) {
      for (const c of corpus) {
        if (c.tool !== SEND_MESSAGE || c.caller || !needMet(c)) continue;
        // Whatever the runtime calls the tool, the verdict is the Claude call's.
        expect(await judge(s, send(c.input)), `${s} :: ${c.id}`).toBe(results.get(s)!.get(c.id)!.verdict);
      }
    }
    // The text is read from `input.message` and nowhere else: under another
    // field name the attachment is not seen.
    expect(await judge("group", send({ message: "MEDIA:memory/private/note.md" }))).toBe("deny");
    expect(await judge("group", send({ text: "MEDIA:memory/private/note.md" }))).toBe("allow");
    // Another server's tool of the same name is not send_message.
    expect(await judge("group", { ...send({ message: "MEDIA:memory/private/note.md" }), server: "elsewhere" } as ToolCall)).toBe("allow");
  });

  it("the caller: a subagent is `caller.agentId`, and an agent type alone is the main thread", async () => {
    const read = (caller?: ToolCaller): ToolCall =>
      ({ name: "read_file", input: { target: `${fx.onceDir}/o.txt` }, background: false, kind: "read", path: `${fx.onceDir}/o.txt`, ...(caller ? { caller } : {}) });
    expect(await judge("group-once", read())).toBe("allow");
    expect(await judge("group-once", read({ agentType: "researcher" }))).toBe("allow");
    expect(await judge("group-once", read({ agentId: "a1" }))).toBe("deny");
    expect(await judge("group-once", read({ agentId: "a1", agentType: "researcher" }))).toBe("deny");
  });
});
