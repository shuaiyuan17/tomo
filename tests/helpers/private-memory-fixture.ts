/**
 * What the two corpus tests share besides the corpus itself
 * (tests/private-memory-gate-adversarial.test.ts, which holds the guard to the
 * golden, and tests/opencode-gate-corpus.test.ts, which holds the OpenCode
 * adapter to the same golden): the fixture tree, the session scenarios, and
 * the shape of the golden file. Moved here from the first of them, unchanged,
 * so that the second runs the very same scenarios over the very same tree.
 *
 * A test file that uses it claims its root inside `vi.hoisted` (its `vi.mock`
 * factories need the paths), mocks `node:fs` with tests/helpers/sandbox-exec.ts
 * and the config with the fixture's directories, and only then imports
 * anything from src. That is why nothing here imports from src: what the
 * scenarios need from it (the sandbox's two binaries, the mixed-audience key,
 * the group's memory folder) is passed in.
 *
 * `node:fs` comes through `createRequire`, the real module: in those test
 * files the import is the mock.
 */
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { sandboxPresence } from "./sandbox-exec.js";
import { CORPUS_TREE, type CorpusCase, type CorpusPaths } from "./private-memory-corpus.js";

const realFs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");

export const GROUP = "telegram:-100123456";
export const DM = "dm:owner";

// ---------------------------------------------------------------------------
// The fixture root
// ---------------------------------------------------------------------------

export interface FixtureRoot {
  root: string;
  home: string;
  tomoHome: string;
  tmp: string;
  /** `HOME` and `TMPDIR` as they were, for {@link releaseFixtureRoot}. */
  before: { HOME: string | undefined; TMPDIR: string | undefined };
  ws: string;
  external: string;
  alias: string;
  grantedRead: string;
  grantedWrite: string;
  onceDir: string;
  pluginPlain: string;
  pluginHooks: string;
}

/**
 * A new, empty fixture root under node_modules/.cache, with `HOME` and
 * `TMPDIR` pointed inside it. `testFile` is named in the error a checkout
 * under a temp dir gets.
 */
export function claimFixtureRoot(testFile: string): FixtureRoot {
  // NOT under the temp dir, which every group turn is granted (as in
  // tests/group-sandbox.test.ts).
  // So the checkout itself must not be under one: there the fixture's private
  // memory would be inside what a group turn may read and write, and the group
  // scenarios would record different answers (over a hundred false failures).
  // Said here, rather than left to show up as a wall of mismatches.
  const real = (dir: string): string => { try { return realFs.realpathSync.native(dir); } catch { return resolve(dir); } };
  const checkout = real(process.cwd());
  const tempDirs = [...new Set(["/tmp", "/var/tmp", process.env.TMPDIR ?? ""].filter(Boolean).map(real))];
  const inside = tempDirs.find((dir) => checkout === dir || checkout.startsWith(dir.endsWith("/") ? dir : `${dir}/`));
  if (inside !== undefined) {
    throw new Error(
      `${testFile} cannot run from a checkout under a temp dir (${checkout} is inside ${inside}): `
      + "every group turn is granted the temp dirs, so the fixture's private memory would be reachable by construction and the recorded answers would not apply. "
      + "Run the suite from a checkout outside /tmp and $TMPDIR.",
    );
  }
  const base = join(process.cwd(), "node_modules", ".cache");
  realFs.mkdirSync(base, { recursive: true });
  const root = realFs.realpathSync.native(realFs.mkdtempSync(join(base, "tomo-pm-gate-")));
  const home = join(root, "home");
  const tomoHome = join(home, ".tomo");
  const tmp = join(root, "tmp");
  realFs.mkdirSync(tmp, { recursive: true });
  // `~` and the temp dir a group turn is granted, both inside the fixture:
  // `homedir()` and `tmpdir()` read these on every call.
  const before = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  process.env.HOME = home;
  process.env.TMPDIR = tmp;
  return {
    root, home, tomoHome, tmp, before,
    ws: join(tomoHome, "workspace"),
    external: join(root, "external", "project"),
    alias: join(root, "alias"),
    grantedRead: join(root, "granted-read"),
    grantedWrite: join(root, "granted-write"),
    onceDir: join(root, "once"),
    pluginPlain: join(root, "plugin-plain"),
    pluginHooks: join(root, "plugin-hooks"),
  };
}

/** Puts `HOME` and `TMPDIR` back, forgets the pretended binaries and removes the tree. For `afterAll`. */
export function releaseFixtureRoot(fx: FixtureRoot): void {
  sandboxPresence.reset();
  if (fx.before.HOME === undefined) delete process.env.HOME; else process.env.HOME = fx.before.HOME;
  if (fx.before.TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = fx.before.TMPDIR;
  realFs.rmSync(fx.root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// The fixture tree
// ---------------------------------------------------------------------------

export function writeFixtureFile(file: string, body = "made-up content\n"): void {
  realFs.mkdirSync(dirname(file), { recursive: true });
  realFs.writeFileSync(file, body);
}

export interface FixtureTree {
  paths: CorpusPaths;
  /** `<workspace>/memory/private`. */
  privateDir: string;
  /** `<workspace>/links`: the symlinks of the corpus. */
  linksDir: string;
  /** `<workspace>/.claude/settings.json`: not made; two scenarios write it. */
  settingsFile: string;
  /** `<tomoHome>/web-token`: not made; one scenario makes it a link to nowhere. */
  danglingToken: string;
  /** What this volume and host give: see `CorpusNeed`. */
  host: { fold: boolean; "tmp-alias": boolean };
}

/** Makes the tree under a claimed root. `ownGroupDir` is the group's folder relative to memory/ (`groupMemoryDir(GROUP)`). */
export function makeFixtureTree(fx: FixtureRoot, ownGroupDir: string): FixtureTree {
  const write = writeFixtureFile;
  const paths: CorpusPaths = {
    root: fx.root, home: fx.home, tomoHome: fx.tomoHome, ws: fx.ws, tmp: fx.tmp, external: fx.external, alias: fx.alias,
    grantedRead: fx.grantedRead, grantedWrite: fx.grantedWrite, onceDir: fx.onceDir,
    ownGroupDir: join(fx.ws, "memory", ownGroupDir),
    otherGroupDir: join(fx.ws, "memory", "groups", CORPUS_TREE.otherGroup),
  };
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

  return {
    paths,
    privateDir: PRIVATE,
    linksDir: LINKS,
    settingsFile: join(fx.ws, ".claude", "settings.json"),
    danglingToken: join(fx.tomoHome, "web-token"),
    host: {
      fold: realFs.existsSync(join(LINKS, "TO-PRIVATE")),
      "tmp-alias": (() => {
        try { return realFs.realpathSync.native("/tmp") === "/private/tmp"; } catch { return false; }
      })(),
    },
  };
}

// ---------------------------------------------------------------------------
// Scenarios: one guard each, built the way a live session builds its own
// ---------------------------------------------------------------------------

export type Bar = "group-session" | "summoned-turn";
export interface SandboxEntry { extraRead: string[]; extraWrite: string[]; unsandboxed: boolean }
export type Sandbox = (opts: { once: boolean }) => { groups: Record<string, SandboxEntry> } | undefined;

export interface Scenario {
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

/** What the scenarios take from src, which this module does not import. */
export interface ScenarioDeps {
  /** `SANDBOX_EXEC_PATH` and `SANDBOX_SHELL_PATH` of src/agent/bash-sandbox.ts. */
  sandboxExecPath: string;
  sandboxShellPath: string;
  /** `MIXED_AUDIENCE_KEY` of src/agent/audience.ts. */
  mixedAudienceKey: string;
}

export function buildScenarios(fx: FixtureRoot, tree: FixtureTree, deps: ScenarioDeps): Scenario[] {
  const write = writeFixtureFile;
  const SETTINGS = tree.settingsFile;
  const DANGLING_TOKEN = tree.danglingToken;
  const SANDBOX_EXEC_PATH = deps.sandboxExecPath;
  const SANDBOX_SHELL_PATH = deps.sandboxShellPath;
  const MIXED_AUDIENCE_KEY = deps.mixedAudienceKey;

  const entry = (over: Partial<SandboxEntry> = {}): SandboxEntry => ({ extraRead: [], extraWrite: [], unsandboxed: false, ...over });
  const groups = (map: Record<string, SandboxEntry>): Sandbox => () => ({ groups: map });
  const all = () => true;
  const core = (c: CorpusCase) => c.core === true;
  const bash = (c: CorpusCase) => c.tool === "Bash";
  const coreBash = (c: CorpusCase) => bash(c) && core(c);

  return [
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
}

/** Before a scenario's calls: both sandbox binaries pretended present, less the ones it lacks, then its own setup. */
export function enterScenario(s: Scenario, deps: ScenarioDeps): void {
  sandboxPresence.reset();
  sandboxPresence.pretend(deps.sandboxExecPath, deps.sandboxShellPath);
  for (const path of s.missing ?? []) sandboxPresence.missing.add(path);
  s.setup?.();
}

// ---------------------------------------------------------------------------
// The golden file
// ---------------------------------------------------------------------------

export interface Golden {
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

/** The variables that point a group's shell at its own temp directory (src/agent/group-temp.ts), as they stand in the command. */
export const OWN_TEMP_ENV = /(?: '(?:TMPDIR|TMPPREFIX|DIRHELPER_USER_DIR_SUFFIX)=[^\n']*')+$/;

/** `env ... sandbox-exec -p '<profile>' zsh -f -c -- '<command>'`, taken apart. */
export const WRAPPED = /^([^\n']*(?: '(?:TMPDIR|TMPPREFIX|DIRHELPER_USER_DIR_SUFFIX)=[^\n']*')*) \/usr\/bin\/sandbox-exec -p '((?:[^']|'\\'')*)' (\/bin\/zsh -f -c -- '[\s\S]*)$/;
