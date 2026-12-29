import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GroupPathPolicy, HiddenMemoryDeny } from "../src/agent/group-fs-policy.js";
import { OUTER_TMPDIR_ENV } from "./setup/run-temp-root.js";

// The `sandbox-exec` wrap that lets a private-memory-barred turn keep its
// shell. Three layers, tested separately because they fail differently:
//
//  - the pure wrapper (quoting + profile text), where a bug is a mangled
//    command or a deny clause naming the wrong subpath;
//  - the fail-closed path, where a bug hands the model an unsandboxed shell;
//  - the real kernel, run under `sandbox-exec` on macOS, because every claim
//    in the first two layers is worthless if the profile does not actually
//    deny the read.

// `existsSync` answers from `sandboxPresence` first (tests/helpers/sandbox-exec.ts):
// how the fail-closed tests simulate a host without `sandbox-exec` without
// needing one, and a host WITH it (Linux CI) so they reach the branch their
// title names. Otherwise the real module.
vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));

vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: "/ws/memory",
  PRIVATE_MEMORY_DIR: "/ws/memory/private",
  HOME_SCENE_DIR: "/ws/home",
  PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { log } = await import("../src/logger.js");
const { sandboxPresence, sandboxRunsHere } = await import("./helpers/sandbox-exec.js");
const {
  ENV_ALLOWLIST_PREFIX,
  SANDBOX_EXEC_PATH,
  SANDBOX_SHELL_FLAGS,
  SANDBOX_SHELL_PATH,
  foreignPreToolUseHookSource,
  resetBashSandboxForTests,
  kernelRealPath,
  sandboxProfileText,
  sandboxedBashCommand,
  shellSingleQuote,
  wrapWithSandbox,
} = await import("../src/agent/bash-sandbox.js");
const { SYSTEM_READ_DIRS, defaultTempDirs, nodeInstallDirs } = await import("../src/agent/group-fs-policy.js");

/**
 * The policy most tests here use: deny `privateDir`, plus
 * `writeOnly` for writes and `deny` for reads and writes, with nothing granted
 * but the system read set and the temp dirs. Every fixture lives under the temp
 * dir, so the workspace-shaped trees these tests build are reachable exactly
 * as a group's workspace would be.
 */
function policyFor(privateDir: string, writeOnly: readonly string[] = [], deny: readonly string[] = []) {
  return {
    readDirs: [...SYSTEM_READ_DIRS],
    readFiles: [] as string[],
    writeDirs: ["/dev", ...tempDirs()],
    denyDirs: [privateDir, ...deny],
    denyPrefixes: [] as string[],
    writeDenyDirs: [...writeOnly],
  };
}

/** A resolved policy for the pure profile-text tests. */
function resolvedProfile(over: Partial<{ readDirs: string[]; readFiles: string[]; writeDirs: string[]; denyDirs: string[]; denyPrefixes: string[]; writeDenyDirs: string[] }> = {}) {
  return { readDirs: [], readFiles: [], writeDirs: [], denyDirs: [], denyPrefixes: [], writeDenyDirs: [], ...over };
}

// The sandbox is granted the machine's temp dir, as for the daemon (see
// OUTER_TMPDIR_ENV), and the run's own, where the scratch dirs are: that is
// not below it when the run was started with a TMPDIR elsewhere.
const runTemp = tmpdir();
const tempDirs = () => [...defaultTempDirs(), realpathSync.native(runTemp)];
beforeAll(() => { vi.stubEnv("TMPDIR", process.env[OUTER_TMPDIR_ENV]); });
afterAll(() => { vi.unstubAllEnvs(); });

const scratch: string[] = [];
function scratchDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(runTemp, prefix)));
  scratch.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  sandboxPresence.reset();
  resetBashSandboxForTests();
  vi.clearAllMocks();
});

describe("wrapWithSandbox — the exact command the Bash tool will run", () => {
  // A stand-in for the real profile: short, and it still carries the newlines
  // and double quotes that make the inline form worth testing.
  const PROFILE = `(version 1)\n(deny file-read* (subpath "/ws/p"))\n`;
  const QUOTED = `'(version 1)\n(deny file-read* (subpath "/ws/p"))\n'`;

  it("passes the profile INLINE with -p, so there is no file to tamper with", () => {
    // The profile goes inline with `-p`, not in a file: a file would sit
    // outside the deny set, owned by the same uid, under `(allow default)`,
    // and one `echo > …/bash-sandbox.sb` from the sandboxed shell would run
    // the next command of the same turn unsandboxed. In this process's argv
    // the sandboxed command cannot reach it at all.
    const wrapped = wrapWithSandbox("ls -la /tmp", PROFILE);
    expect(wrapped).toBe(`${ENV_ALLOWLIST_PREFIX} /usr/bin/sandbox-exec -p ${QUOTED} /bin/zsh -f -c -- 'ls -la /tmp'`);
    expect(wrapped).not.toMatch(/sandbox-exec -f /);
    expect(wrapped).not.toContain(".sb");
  });

  it("ends zsh's option list with -- so a dash-leading command still runs", () => {
    // Without it, `zsh -lc '-n …'` is `zsh: bad option string` and the command
    // never runs at all — zsh reads the leading dash as one of its own flags.
    expect(wrapWithSandbox("-n true || echo fell-through", PROFILE))
      .toBe(`${ENV_ALLOWLIST_PREFIX} /usr/bin/sandbox-exec -p ${QUOTED} /bin/zsh -f -c -- '-n true || echo fell-through'`);
  });

  it("escapes single quotes by closing, quoting and reopening", () => {
    // `'` → `'\''`: the only character a single-quoted shell word cannot hold.
    expect(wrapWithSandbox(`echo 'hi there'`, PROFILE)).toBe(
      `${ENV_ALLOWLIST_PREFIX} /usr/bin/sandbox-exec -p ${QUOTED} /bin/zsh -f -c -- 'echo '\\''hi there'\\'''`,
    );
  });

  it("carries a multi-line heredoc through unchanged", () => {
    const heredoc = ["cat <<'EOF'", "line one with 'quotes'", "  line two", "EOF"].join("\n");
    expect(wrapWithSandbox(heredoc, PROFILE)).toBe(
      `${ENV_ALLOWLIST_PREFIX} /usr/bin/sandbox-exec -p ${QUOTED} /bin/zsh -f -c -- `
      + `'cat <<'\\''EOF'\\''\nline one with '\\''quotes'\\''\n  line two\nEOF'`,
    );
  });

  it("single-quotes the profile so its newlines survive as one shell word", () => {
    // The rewrite is handed back as a command LINE, not an argv, so the whole
    // multi-line profile has to reach the outer shell as a single word.
    const wrapped = wrapWithSandbox("true", sandboxProfileText(resolvedProfile({ denyDirs: ["/ws/memory/private"] })));
    expect(wrapped).toContain(`-p '(version 1)\n(deny default)\n`);
    expect(wrapped.split(`' ${SANDBOX_SHELL_PATH} `)).toHaveLength(2);
  });

  it("leaves $, backticks and backslashes for the inner shell, not the outer one", () => {
    // Inside single quotes the outer shell expands nothing, so the inner shell
    // sees the command byte for byte. A scheme that escaped `$` would change
    // the meaning of the command it is supposed to be transporting.
    expect(shellSingleQuote('echo $HOME `id -u` "a\\b"')).toBe(`'echo $HOME \`id -u\` "a\\b"'`);
  });
});

describe("the PATH a group's shell gets", () => {
  const HOME = "/h/a b[x]*";
  // No stdin: a bash built to read the system bashrc when its stdin is a socket (Debian's, under an
  // agent's harness) would have that file change PATH before the prefix runs.
  const pathFrom = (PATH: string, env: Record<string, string> = {}) => ["/bin/sh", "/bin/bash", "/bin/zsh"].flatMap((shell) => {
    const run = spawnSync(shell, ["-c", `${ENV_ALLOWLIST_PREFIX} /usr/bin/printenv PATH`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { HOME, PATH, ...env } });
    return run.error ? [] : [run.stdout.trimEnd()]; // Linux has no zsh.
  });

  it.each([
    ["the CLI's rm folder, first", `${HOME}/.claude/rm-guard/abc:/opt/a b:/bin`, {}, "/opt/a b:/bin"],
    ["with a config folder of its own", "/c d/rm-guard/abc:/bin", { CLAUDE_CONFIG_DIR: "/c d" }, "/bin"],
  ])("leaves out %s", (_what, path, env, expected) => {
    expect(new Set(pathFrom(path, env))).toEqual(new Set([expected]));
  });

  it.each([
    ["no such folder", "/opt/homebrew/bin:/usr/bin:/bin"],
    ["one that is not first", `/usr/bin:${HOME}/.claude/rm-guard/abc:/bin`],
    ["one of the same name elsewhere", "/other/.claude/rm-guard/abc:/bin"],
    ["another folder of the CLI's", `${HOME}/.claude/plugins/rm-guard/abc:/bin`],
    ["a name that only begins the same", `${HOME}/.claude/rm-guard-2/abc:/bin`],
  ])("is otherwise the one it was given: %s", (_what, path) => {
    expect(new Set(pathFrom(path))).toEqual(new Set([path]));
  });
});

/** The shells the round-trip below runs through.
 *
 *  `/bin/sh -c` always, and it is not a weaker test of the thing that matters:
 *  the quoting is POSIX single-quoting, `'` → `'\''`, whose semantics are
 *  identical in every POSIX shell. Linux CI has no zsh, and a test that only
 *  runs on the maintainer's laptop is a test that stops running.
 *
 *  `/bin/zsh` as well when it exists, which on macOS (the only platform the
 *  sandbox itself runs on) is always, with the flags `wrapWithSandbox` puts
 *  there (`SANDBOX_SHELL_FLAGS` and `--`, read from the module rather than
 *  retyped, so a change of flags is a change of what this tests). That case
 *  exercises the exact shell and exact flags production uses, so the portable
 *  case never becomes the only evidence on the machine that matters. */
const ROUNDTRIP_SHELLS: Array<[string, string[]]> = [
  ["/bin/sh", ["-c", "--"]],
  ...(existsSync(SANDBOX_SHELL_PATH)
    ? [[SANDBOX_SHELL_PATH, [...SANDBOX_SHELL_FLAGS, "--"]] as [string, string[]]]
    : []),
];

describe("shellSingleQuote — round-tripped through a real shell", () => {
  // The strongest available statement about the quoting: run the quoted word
  // and compare against the command run directly. A mangled escape shows up as
  // different bytes, not as a passing string comparison.
  const shapes: Array<[string, string]> = [
    ["simple", "printf 'a-b-c'"],
    ["single quotes", `printf '%s' "it's here"`],
    ["nested quotes", `printf '%s' 'a'"'"'b'`],
    ["dollar and backtick", "printf '%s' '$NOT_EXPANDED `not run`'"],
    ["heredoc", ["cat <<'EOF'", "x'y", "$z", "EOF"].join("\n")],
    ["multi-line script", "set -e\nv=1\nprintf '%s' \"v=$v\"\n"],
    ["trailing newline", "printf 'done'\n"],
  ];

  const cases = ROUNDTRIP_SHELLS.flatMap(([shell, flags]) =>
    shapes.map(([name, command]) => [`${name} via ${shell}`, shell, flags, command] as const),
  );

  it.each(cases)("%s survives the wrap", (_name, shell, flags, command) => {
    const direct = execFileSync(shell, [...flags, command], { encoding: "utf8" });
    const viaQuote = execFileSync(
      shell,
      [...flags, `${shell} ${flags.join(" ")} ${shellSingleQuote(command)}`],
      { encoding: "utf8" },
    );
    expect(viaQuote).toBe(direct);
  });
});

describe("sandboxProfileText", () => {
  const profile = sandboxProfileText(resolvedProfile({
    readDirs: ["/usr"],
    readFiles: ["/h/.zprofile"],
    writeDirs: ["/ws"],
    denyDirs: ["/ws/memory/private"],
    writeDenyDirs: ["/ws/home"],
  }));
  const lines = profile.split("\n");
  const at = (line: string) => {
    const i = lines.indexOf(line);
    expect(i, line).toBeGreaterThanOrEqual(0);
    return i;
  };

  it("denies by default, never allows by default", () => {
    expect(lines[1]).toBe("(deny default)");
    expect(profile).not.toContain("(allow default)");
  });

  it("allows the listed dirs and files, reads only where it says read", () => {
    at(`(allow file-read* (subpath "/usr"))`);
    at(`(allow file-read* (literal "/h/.zprofile"))`);
    at(`(allow file-read* file-write* (subpath "/ws"))`);
  });

  it("puts every permanent deny AFTER every allow — SBPL applies the last match", () => {
    const lastAllow = Math.max(...lines.map((l, i) => (l.startsWith("(allow file-") ? i : -1)));
    for (const line of [
      `(deny file-read* (subpath "/ws/memory/private"))`,
      `(deny file-write* (subpath "/ws/memory/private"))`,
      `(deny file-write* (subpath "/ws/home"))`,
    ]) expect(at(line)).toBeGreaterThan(lastAllow);
    expect(profile).not.toContain(`(deny file-read* (subpath "/ws/home"))`);
  });

  it("closes localhost, IPv6 and unix sockets but leaves outbound IPv4 open", () => {
    expect(at(`(deny network-outbound (remote ip "localhost:*"))`))
      .toBeGreaterThan(at(`(allow network-outbound (remote ip4 "*:*"))`));
    expect(profile).not.toMatch(/\(allow network-outbound \(remote ip6? /);
    expect(profile).not.toContain("(allow network*)");
  });

  it("with localhost on, closes Tomo's own ports after the outbound allow, and nothing else on this machine", () => {
    const open = sandboxProfileText({ ...resolvedProfile(), localhost: { closedPorts: [9465, 9464, 443] } }).split("\n");
    const allow = open.indexOf(`(allow network-outbound (remote ip4 "*:*"))`);
    for (const port of [9465, 9464, 443]) expect(open.indexOf(`(deny network-outbound (remote ip "localhost:${port}"))`), String(port)).toBeGreaterThan(allow);
    expect(open).not.toContain(`(deny network-outbound (remote ip "localhost:*"))`);
  });

  it("refuses the mach services that reach outside the sandbox, last", () => {
    expect(at(`(deny mach-lookup (global-name "com.apple.SecurityServer"))`)).toBeGreaterThan(at("(allow mach-lookup)"));
  });

  it("escapes a quote in the path rather than closing the literal early", () => {
    expect(sandboxProfileText(resolvedProfile({ denyDirs: [`/ws/me"mo\\ry`] }))).toContain(`(subpath "/ws/me\\"mo\\\\ry")`);
  });
});

describe("nodeInstallDirs", () => {
  /** A `node` at `rel` under a made-up home, followed as the kernel would (real path). */
  function nodeAt(home: string, rel: string): string {
    const path = join(home, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "");
    return path;
  }

  it("opens the folder of one version a version manager or tool cache installed in the home directory", () => {
    const home = scratchDir("tomo-node-home-");
    for (const rel of [
      ".nvm/versions/node/v24.1.0/bin/node",
      ".local/share/fnm/node-versions/v24.1.0/installation/bin/node",
      ".volta/tools/image/node/24.1.0/bin/node",
      ".asdf/installs/nodejs/24.1.0/bin/node",
      "hostedtoolcache/node/24.24.0/arm64/bin/node",
    ]) expect(nodeInstallDirs(nodeAt(home, rel), home), rel).toEqual([join(home, rel, "..", "..")]);
  });

  it("opens nothing that is not one version's folder: the home directory, a folder without a version, or one the system folders cover", () => {
    const home = scratchDir("tomo-node-home-");
    for (const rel of ["bin/node", ".local/bin/node", "tools/node", "v24.1.0/node"]) expect(nodeInstallDirs(nodeAt(home, rel), home), rel).toEqual([]);
    // The version is the home directory's own name: still the home directory.
    const versioned = scratchDir("tomo-node-v24.1.0-");
    expect(nodeInstallDirs(nodeAt(versioned, "bin/node"), versioned)).toEqual([]);
    expect(nodeInstallDirs("/usr/bin/true", home)).toEqual([]);
    expect(nodeInstallDirs(join(home, "missing", "v1.2.3", "bin", "node"), home)).toEqual([]);
  });
});

describe("kernelRealPath", () => {
  it("resolves a symlinked workspace to the path the kernel will check", () => {
    const root = scratchDir("tomo-sbx-real-");
    mkdirSync(join(root, "real", "memory", "private"), { recursive: true });
    symlinkSync(join(root, "real"), join(root, "link"));
    expect(kernelRealPath(join(root, "link", "memory", "private")))
      .toBe(join(root, "real", "memory", "private"));
  });

  it("resolves through the deepest existing ancestor when the dir is not there yet", () => {
    // A fresh workspace has no memory/private/ until the first private note is
    // written, and the boundary has to hold before then.
    const root = scratchDir("tomo-sbx-absent-");
    mkdirSync(join(root, "real", "memory"), { recursive: true });
    symlinkSync(join(root, "real"), join(root, "link"));
    expect(kernelRealPath(join(root, "link", "memory", "private")))
      .toBe(join(root, "real", "memory", "private"));
  });

  // A dangling symlink at `memory/private` must not be swallowed by the
  // ancestor walk: the link resolves to nothing, the walk would return the
  // link's own path, the profile would deny a path no read ever goes
  // through, and the target the files would land in would never be denied.
  // A background command spawned by the turn could just wait for it to appear.
  it("fails closed when the private path is a symlink whose target does not exist", () => {
    const root = scratchDir("tomo-sbx-dangling-");
    symlinkSync(join(root, "nowhere"), join(root, "private"));
    expect(kernelRealPath(join(root, "private"))).toBeNull();
  });

  it("fails closed on a symlink loop rather than walking up past it", () => {
    const root = scratchDir("tomo-sbx-loop-");
    symlinkSync(join(root, "b"), join(root, "a"));
    symlinkSync(join(root, "a"), join(root, "b"));
    expect(kernelRealPath(join(root, "a"))).toBeNull();
  });

  // The `..` fail-open. Before Node 26.15, `fs.realpathSync` folds `..` lexically
  // before following links; `realpath(3)` — and therefore `open(2)` — applies it
  // after. One `..` behind a symlink makes them disagree, and the JS answer names a
  // directory the profile would deny while the kernel opens a different one. Red
  // against that JS resolver: it returns `<root>/secret`, the kernel opens
  // `<root>/target/secret`. What the JS resolver itself says is not asserted: it
  // depends on the Node version.
  it("resolves .. the way the kernel does, not the way the JS resolver does", () => {
    const root = scratchDir("tomo-sbx-dotdot-");
    mkdirSync(join(root, "target", "deep"), { recursive: true });
    mkdirSync(join(root, "target", "secret"), { recursive: true });
    mkdirSync(join(root, "secret"), { recursive: true });
    mkdirSync(join(root, "memory"), { recursive: true });
    symlinkSync(join(root, "target", "deep"), join(root, "hop"));
    symlinkSync("../hop/../secret", join(root, "memory", "private"));

    const spelled = join(root, "memory", "private");
    // What the kernel will really open, asked of the kernel's own resolver.
    expect(kernelRealPath(spelled)).toBe(realpathSync.native(spelled));
    expect(kernelRealPath(spelled)).toBe(join(root, "target", "secret"));
  });

  it("refuses a spelled path containing a .. segment outright", () => {
    // The ancestor walk is lexical, so a `..` in a not-yet-existing part of the
    // path would be folded by the wrong rules. Nothing in the harness spells the
    // private dir that way, so refusing costs nothing.
    const root = scratchDir("tomo-sbx-spelled-dotdot-");
    mkdirSync(join(root, "memory", "private"), { recursive: true });
    // Built by concatenation, not `join`, which would normalize the `..` away
    // before the function ever saw it — as it does for the real caller, which is
    // why refusing this spelling costs nothing.
    expect(kernelRealPath(`${root}/memory/../memory/private`)).toBeNull();
  });

  it("still resolves a symlink that points somewhere real", () => {
    const root = scratchDir("tomo-sbx-livelink-");
    mkdirSync(join(root, "target"), { recursive: true });
    symlinkSync(join(root, "target"), join(root, "private"));
    expect(kernelRealPath(join(root, "private"))).toBe(join(root, "target"));
  });
});

describe("sandboxedBashCommand — fail closed, never to an unsandboxed shell", () => {
  // Pretend both binaries are there, so each test below reaches the check its
  // title names on every host; the two "absent" tests take one away again.
  // Without this, on Linux every case would return null at the first
  // presence check and pass whatever the resolver or the hook scan did.
  beforeEach(() => {
    sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
  });

  it("returns null when sandbox-exec is absent", () => {
    sandboxPresence.missing.add(SANDBOX_EXEC_PATH);
    expect(sandboxedBashCommand("ls", policyFor(scratchDir("tomo-sbx-nosbx-")))).toBeNull();
  });

  it("returns null when the shell is absent", () => {
    sandboxPresence.missing.add(SANDBOX_SHELL_PATH);
    expect(sandboxedBashCommand("ls", policyFor(scratchDir("tomo-sbx-nosh-")))).toBeNull();
  });

  it("returns null when the deny dir cannot be resolved", () => {
    // Same dangling-symlink case, at the level the guard actually calls:
    // an unresolvable scope must withhold the shell, not sandbox it loosely.
    const root = scratchDir("tomo-sbx-unresolvable-");
    symlinkSync(join(root, "nowhere"), join(root, "private"));
    expect(sandboxedBashCommand("ls", policyFor(join(root, "private")))).toBeNull();
    // The presence check is passed (see the beforeEach), so it is the resolver
    // that refused, on every host.
    expect(vi.mocked(log.warn).mock.calls[0][0]).toMatchObject({
      reason: expect.stringContaining("cannot resolve the real path"),
    });
  });

  it("returns null when a data dir (read+write deny) cannot be resolved", () => {
    const dir = scratchDir("tomo-sbx-data-");
    const dangling = join(dir, "data");
    symlinkSync(join(dir, "nowhere"), dangling);
    expect(sandboxedBashCommand("echo hi", policyFor(join(dir, "private"), [], [dangling]))).toBeNull();
    expect(vi.mocked(log.warn).mock.calls[0][0]).toMatchObject({
      reason: expect.stringContaining(`cannot resolve the real path of ${dangling}`),
    });
  });

  it("returns null when the home (write-only deny) cannot be resolved", () => {
    // The second barred directory fails closed exactly like the first.
    const root = scratchDir("tomo-sbx-home-unresolvable-");
    symlinkSync(join(root, "nowhere"), join(root, "home"));
    expect(sandboxedBashCommand("ls", policyFor(scratchDir("tomo-sbx-home-priv-"), [join(root, "home")]))).toBeNull();
    expect(vi.mocked(log.warn).mock.calls[0][0]).toMatchObject({
      reason: expect.stringContaining("writes under it cannot be denied"),
    });
    // And a `..` spelling of it is refused like the private dir's.
    expect(sandboxedBashCommand("ls", policyFor(scratchDir("tomo-sbx-home-priv2-"), [`${root}/x/../home`]))).toBeNull();
  });

  it("returns null when a foreign PreToolUse hook could rewrite the sandbox away", () => {
    // Registering our rewrite last does not make it final: the CLI keeps the
    // last `updatedInput` it sees, and project/plugin hooks arrive through its
    // merge, not ours. We cannot prove a hook we did not write leaves the
    // command alone, so we do not run one.
    const root = scratchDir("tomo-sbx-foreign-");
    const settings = join(root, "settings.json");
    writeFileSync(settings, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] },
    }));
    const scan = { settingsFiles: [settings], pluginDirs: [] };
    expect(sandboxedBashCommand("ls", policyFor(scratchDir("tomo-sbx-foreign-priv-")), scan)).toBeNull();
    // And it is the hook that refused: the same call without it wraps.
    expect(sandboxedBashCommand("ls", policyFor(scratchDir("tomo-sbx-foreign-priv2-")), {
      settingsFiles: [],
      pluginDirs: [],
    })).toContain(SANDBOX_EXEC_PATH);
  });

  it("logs the fallback exactly once, however many commands are refused", () => {
    sandboxPresence.missing.add(SANDBOX_EXEC_PATH);
    const dir = scratchDir("tomo-sbx-warnonce-");
    for (let i = 0; i < 4; i++) expect(sandboxedBashCommand("ls", policyFor(dir))).toBeNull();
    expect(vi.mocked(log.warn).mock.calls).toHaveLength(1);
    expect(vi.mocked(log.warn).mock.calls[0][1]).toContain("withholding the shell instead");
  });

  it("logs a second, different fail-closed reason too", () => {
    sandboxPresence.missing.add(SANDBOX_EXEC_PATH);
    const dir = scratchDir("tomo-sbx-warntwo-");
    expect(sandboxedBashCommand("ls", policyFor(dir))).toBeNull();
    sandboxPresence.missing.delete(SANDBOX_EXEC_PATH);
    sandboxPresence.missing.add(SANDBOX_SHELL_PATH);
    expect(sandboxedBashCommand("ls", policyFor(dir))).toBeNull();
    expect(sandboxedBashCommand("ls", policyFor(dir))).toBeNull();
    expect(vi.mocked(log.warn).mock.calls.map(([fields]) => (fields as { reason: string }).reason)).toEqual([
      "sandbox-exec is not present on this host",
      `${SANDBOX_SHELL_PATH} is not present on this host`,
    ]);
  });

  it("wraps when the sandbox is available, with the profile inline", () => {
    const dir = scratchDir("tomo-sbx-ok-");
    const home = kernelRealPath("/ws/home")!;
    const policy = policyFor(dir, [home]);
    expect(sandboxedBashCommand("echo hi", policy)).toBe(wrapWithSandbox("echo hi", sandboxProfileText({
      readDirs: policy.readDirs.map((d) => kernelRealPath(d)!),
      readFiles: policy.readFiles.map((d) => kernelRealPath(d)!),
      writeDirs: policy.writeDirs.map((d) => kernelRealPath(d)!),
      denyDirs: [dir],
      denyPrefixes: [],
      writeDenyDirs: [home],
    })));
  });

  it("puts the whole policy in the command, and nothing on disk", () => {
    const dir = scratchDir("tomo-sbx-nofile-");
    const wrapped = sandboxedBashCommand("echo hi", policyFor(dir))!;
    // Every deny clause travels in the argv, so there is no second place the
    // policy could be read from — and therefore none to overwrite.
    for (const clause of ["(deny default)", `(deny file-read* (subpath "${dir}"))`]) {
      expect(wrapped).toContain(clause);
    }
    expect(wrapped).not.toContain(".sb");
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("sandboxedBashCommand — every path the profile names, resolved in order", () => {
  beforeEach(() => {
    sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
  });

  /** A policy naming every kind of path, all of them resolvable, under `d`. */
  function fullPolicy(d: string): GroupPathPolicy {
    for (const sub of ["private", "groups/own", "memory/notes", "target", "target2", "pt/k", "ws", "tmp"]) mkdirSync(join(d, sub), { recursive: true });
    return {
      ...policyFor(join(d, "private")),
      readDirs: [d, `${d}/x/../gone`],
      denyPrefixes: [join(d, "ws", "pre")],
      writeDenyDirs: [join(d, "ws")],
      writeDenyFiles: [join(d, "ws", "CLAUDE.md")],
      writeDenyLinks: ["/l"],
      writeDenyFolder: { name: ".claude", within: [d] },
      writeDenyAnywhere: ["AGENTS.md"],
      localhost: { closedPorts: [1] },
      tempDir: join(d, "tmp"),
      otherTemps: { prefix: join(d, "tmp-"), own: join(d, "tmp") },
      otherGroupMemory: { groupsDir: join(d, "groups"), ownDir: join(d, "groups", "own"), linkTargets: [join(d, "target")] },
      hiddenMemory: { memoryDir: join(d, "memory"), keepDirs: [join(d, "memory", "notes")], keepCore: false, linkTargets: [join(d, "target2")], partLinks: [{ target: join(d, "pt"), keep: [join(d, "pt", "k")] }] },
    };
  }

  it("wraps with every path as the kernel sees it, an unresolvable allow left out", () => {
    const d = scratchDir("tomo-sbx-full-");
    const policy = fullPolicy(d);
    expect(sandboxedBashCommand("echo hi", policy)).toBe(wrapWithSandbox("echo hi", sandboxProfileText({
      readDirs: [d],
      readFiles: [],
      writeDirs: policy.writeDirs.map((dir) => kernelRealPath(dir)!),
      denyDirs: [join(d, "private"), join(d, "target"), join(d, "target2")],
      denyPrefixes: [join(d, "ws", "pre")],
      writeDenyDirs: [join(d, "ws")],
      localhost: { closedPorts: [1] },
      toolTempFiles: true,
      denyLinks: ["/l"],
      writeDenyNames: [{ dir: join(d, "ws"), below: "CLAUDE.md" }],
      writeDenyFolder: { name: ".claude", within: [d] },
      writeDenyAnywhere: ["AGENTS.md"],
      otherGroups: { groupsDir: join(d, "groups"), ownDir: join(d, "groups", "own") },
      hiddenMemory: { memoryDir: join(d, "memory"), keepDirs: [join(d, "memory", "notes")], keepCore: false, partLinks: [{ target: join(d, "pt"), keep: [join(d, "pt", "k")] }] },
      otherTemps: { prefix: join(d, "tmp-"), own: join(d, "tmp") },
    }), join(d, "tmp")));
  });

  it("all of memory kept, no part links and no own group folder", () => {
    const d = scratchDir("tomo-sbx-full2-");
    const full = fullPolicy(d);
    const policy: GroupPathPolicy = {
      ...full,
      otherGroupMemory: { groupsDir: join(d, "groups"), linkTargets: [] },
      hiddenMemory: { memoryDir: join(d, "memory"), keepDirs: "all", keepCore: true, linkTargets: [] } as unknown as HiddenMemoryDeny,
    };
    const wrapped = sandboxedBashCommand("echo hi", policy);
    expect(wrapped).toBe(wrapWithSandbox("echo hi", sandboxProfileText({
      readDirs: [d],
      readFiles: [],
      writeDirs: policy.writeDirs.map((dir) => kernelRealPath(dir)!),
      denyDirs: [join(d, "private")],
      denyPrefixes: [join(d, "ws", "pre")],
      writeDenyDirs: [join(d, "ws")],
      localhost: { closedPorts: [1] },
      toolTempFiles: true,
      denyLinks: ["/l"],
      writeDenyNames: [{ dir: join(d, "ws"), below: "CLAUDE.md" }],
      writeDenyFolder: { name: ".claude", within: [d] },
      writeDenyAnywhere: ["AGENTS.md"],
      otherGroups: { groupsDir: join(d, "groups") },
      hiddenMemory: { memoryDir: join(d, "memory"), keepDirs: "all", keepCore: true },
      otherTemps: { prefix: join(d, "tmp-"), own: join(d, "tmp") },
    }), join(d, "tmp")));
  });

  it("lets an error that is not an unresolvable deny propagate, reported as nothing withheld", () => {
    const d = scratchDir("tomo-sbx-throw-");
    const policy = fullPolicy(d);
    // Not a path at all: resolving it throws, which is no reason to withhold.
    policy.otherGroupMemory!.linkTargets.push(42 as unknown as string);
    expect(() => sandboxedBashCommand("ls", policy)).toThrow(TypeError);
    expect(vi.mocked(log.warn)).not.toHaveBeenCalled();
  });

  // Each case breaks its own path and every one resolved after it: the reason
  // logged is the case's own, so the order the paths are resolved in shows.
  const breakers: Array<[name: string, brk: (p: GroupPathPolicy, d: string) => void, reason: (d: string) => string]> = [
    ["a read and write deny", (p, d) => { p.denyDirs.push(`${d}/x/../p`); }, (d) => `cannot resolve the real path of ${d}/x/../p, so its subpath cannot be denied`],
    ["a deny prefix", (p, d) => { p.denyPrefixes.push(`${d}/x/../a/pre`); }, (d) => `cannot resolve the real path of ${d}/x/../a, so pre* cannot be denied`],
    ["a write deny", (p, d) => { p.writeDenyDirs.push(`${d}/x/../w`); }, (d) => `cannot resolve the real path of ${d}/x/../w, so writes under it cannot be denied`],
    ["groups/ unlisted", (p) => { p.otherGroupMemory!.unresolvable = "groups/ cannot be listed"; }, () => "groups/ cannot be listed"],
    ["groups/ itself", (p, d) => { p.otherGroupMemory!.groupsDir = `${d}/x/../groups`; }, (d) => `cannot resolve the real path of ${d}/x/../groups, so other groups' memory cannot be denied`],
    ["a link in groups/", (p, d) => { p.otherGroupMemory!.linkTargets.push(`${d}/x/../t1`); }, (d) => `cannot resolve the real path of ${d}/x/../t1, so its subpath cannot be denied`],
    ["memory/ unlisted", (p) => { p.hiddenMemory!.unresolvable = "memory/ cannot be listed"; }, () => "memory/ cannot be listed"],
    ["memory/ itself", (p, d) => { p.hiddenMemory!.memoryDir = `${d}/x/../memory`; }, (d) => `cannot resolve the real path of ${d}/x/../memory, so the memory this group may not see cannot be denied`],
    ["a kept folder outside memory/", (p, d) => { p.hiddenMemory!.keepDirs = [join(d, "elsewhere")]; }, () => "a memory folder this group may see is not inside memory/"],
    ["a part link", (p, d) => { p.hiddenMemory!.partLinks.push({ target: `${d}/x/../pt`, keep: [] }); }, (d) => `cannot resolve the real path of ${d}/x/../pt, so its subpath cannot be denied`],
    ["a link in memory/", (p, d) => { p.hiddenMemory!.linkTargets.push(`${d}/x/../t2`); }, (d) => `cannot resolve the real path of ${d}/x/../t2, so its subpath cannot be denied`],
    ["a loaded file's folder", (p, d) => { p.writeDenyFiles!.push(`${d}/x/../f/CLAUDE.md`); }, (d) => `cannot resolve the real path of ${d}/x/../f, so writes of CLAUDE.md cannot be denied`],
  ];

  it.each(breakers.map(([name], i) => [name, i] as const))("%s withholds the shell, ahead of everything resolved after it", (_name, i) => {
    const d = scratchDir("tomo-sbx-order-");
    const policy = fullPolicy(d);
    for (const [, brk] of breakers.slice(i)) brk(policy, d);
    expect(sandboxedBashCommand("ls", policy)).toBeNull();
    expect(vi.mocked(log.warn).mock.calls.map(([fields]) => (fields as { reason: string }).reason)).toEqual([breakers[i][2](d)]);
  });
});

// Registering our rewrite last in our own hook array does not make it final: the
// CLI keeps the last `updatedInput` any PreToolUse hook produces, and hooks from
// project settings and plugins reach it through its own merge. A foreign hook
// that echoes `tool_input` back therefore restores the unsandboxed command. We
// cannot hold that boundary, so we decline to run instead.
describe("foreignPreToolUseHookSource", () => {
  const none = { settingsFiles: [], pluginDirs: [] };

  it("finds nothing when there are no settings files and no plugins", () => {
    expect(foreignPreToolUseHookSource(none)).toBeNull();
  });

  it("ignores a settings file that does not exist", () => {
    const root = scratchDir("tomo-sbx-nosettings-");
    expect(foreignPreToolUseHookSource({
      settingsFiles: [join(root, "settings.json")],
      pluginDirs: [],
    })).toBeNull();
  });

  const settingsWith = (body: unknown): string => {
    const file = join(scratchDir("tomo-sbx-settings-"), "settings.json");
    writeFileSync(file, JSON.stringify(body));
    return file;
  };

  it("names a settings file carrying a PreToolUse hook", () => {
    const file = settingsWith({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] },
    });
    expect(foreignPreToolUseHookSource({ settingsFiles: [file], pluginDirs: [] }))
      .toContain("hooks.PreToolUse");
  });

  it("counts a PreToolUse hook whose matcher never mentions Bash", () => {
    // A matcher is a pattern. Deciding which patterns match "Bash" means
    // reimplementing the CLI's matching, which is not ours to do, so any
    // PreToolUse entry counts.
    const file = settingsWith({
      hooks: { PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "true" }] }] },
    });
    expect(foreignPreToolUseHookSource({ settingsFiles: [file], pluginDirs: [] })).not.toBeNull();
  });

  it("allows a settings file with hooks for other events only", () => {
    const file = settingsWith({
      hooks: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] },
    });
    expect(foreignPreToolUseHookSource({ settingsFiles: [file], pluginDirs: [] })).toBeNull();
  });

  it("allows a settings file with no hooks key at all", () => {
    expect(foreignPreToolUseHookSource({
      settingsFiles: [settingsWith({ permissions: { allow: ["Bash"] } })],
      pluginDirs: [],
    })).toBeNull();
  });

  it("refuses a settings file it cannot parse — absence has to be established", () => {
    const file = join(scratchDir("tomo-sbx-badsettings-"), "settings.json");
    writeFileSync(file, "{ this is not json");
    expect(foreignPreToolUseHookSource({ settingsFiles: [file], pluginDirs: [] }))
      .toContain("unreadable");
  });

  it("names a plugin that ships a hooks directory, without reading it", () => {
    const dir = scratchDir("tomo-sbx-plugin-hooks-");
    mkdirSync(join(dir, "hooks"), { recursive: true });
    expect(foreignPreToolUseHookSource({ settingsFiles: [], pluginDirs: [dir] }))
      .toContain("hooks");
  });

  it("names a plugin whose manifest declares hooks", () => {
    const dir = scratchDir("tomo-sbx-plugin-manifest-");
    mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
    writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({
      name: "p", hooks: { PreToolUse: [] },
    }));
    expect(foreignPreToolUseHookSource({ settingsFiles: [], pluginDirs: [dir] })).not.toBeNull();
  });

  it("allows a plugin that ships only skills and commands", () => {
    // The realistic case, and the one that decides whether this feature works at
    // all for anyone with a plugin installed: no hooks dir, no hooks in the
    // manifest, so nothing here can displace the rewrite.
    const dir = scratchDir("tomo-sbx-plugin-plain-");
    mkdirSync(join(dir, "skills"), { recursive: true });
    mkdirSync(join(dir, "commands"), { recursive: true });
    mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
    writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "p" }));
    expect(foreignPreToolUseHookSource({ settingsFiles: [], pluginDirs: [dir] })).toBeNull();
  });
});

const sandboxRuns = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);

describe.runIf(sandboxRuns)("under a real sandbox-exec", () => {
  /** A workspace-shaped tree: one private file, one public sibling. */
  function workspace(): { priv: string; pub: string; dir: string } {
    const dir = scratchDir("tomo-sbx-kernel-");
    mkdirSync(join(dir, "memory", "private"), { recursive: true });
    writeFileSync(join(dir, "memory", "private", "note.txt"), "SECRET\n");
    writeFileSync(join(dir, "memory", "MEMORY.md"), "PUBLIC\n");
    return { priv: join(dir, "memory", "private"), pub: join(dir, "memory", "MEMORY.md"), dir };
  }

  /** Run `command` the way the Bash tool would once the hook has rewritten it.
   *  `/bin/zsh -lc` on the OUTSIDE too, because `updatedInput` hands the tool a
   *  command LINE, not an argv. */
  function runSandboxed(
    command: string,
    privateDir: string,
    writeOnlyDirs?: readonly string[],
    denyDirs?: readonly string[],
  ): { code: number; out: string } {
    const wrapped = sandboxedBashCommand(command, policyFor(privateDir, writeOnlyDirs, denyDirs));
    expect(wrapped).not.toBeNull();
    try {
      return {
        code: 0,
        out: execFileSync("/bin/zsh", ["-lc", wrapped!], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
      };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { code: e.status ?? -1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
  }

  it("denies Tomo's data/ (usage ledger, transcripts) to reads and writes, however the path is spelled", () => {
    const { priv, dir } = workspace();
    const data = join(dir, "tomo-home", "data");
    mkdirSync(join(data, "usage"), { recursive: true });
    writeFileSync(join(data, "usage", "2026-11.ndjson"), "{\"trigger\":\"DM SNIPPET\"}\n");
    symlinkSync(data, join(dir, "innocent"));
    for (const command of [
      `cat ${shellSingleQuote(join(data, "usage", "2026-11.ndjson"))}`,
      `cat ${shellSingleQuote(join(dir, "innocent", "usage", "2026-11.ndjson"))}`,
      `node -e 'process.stdout.write(require("node:fs").readFileSync(process.argv[1].replace("X","usage"),"utf8"))' ${shellSingleQuote(join(data, "X", "2026-11.ndjson"))}`,
      `ls ${shellSingleQuote(data)}`,
      `echo x >> ${shellSingleQuote(join(data, "usage", "2026-11.ndjson"))}`,
      `mv ${shellSingleQuote(data)} ${shellSingleQuote(join(dir, "moved"))}`,
    ]) {
      const run = runSandboxed(command, priv, [], [data]);
      expect(run.code, command).not.toBe(0);
      expect(run.out).not.toContain("DM SNIPPET");
    }
    // Everything else still works.
    expect(runSandboxed(`cat ${shellSingleQuote(join(dir, "memory", "MEMORY.md"))}`, priv, [], [data])).toMatchObject({ code: 0 });
    expect(readFileSync(join(data, "usage", "2026-11.ndjson"), "utf8")).toBe("{\"trigger\":\"DM SNIPPET\"}\n");
  });

  it("lets the shell read Tomo's home but not write, create, move or remove anything in it", () => {
    const { priv, dir } = workspace();
    const home = join(dir, "home");
    mkdirSync(home);
    writeFileSync(join(home, "scene.json"), "{\"version\":1}\n");
    const read = runSandboxed(`cat ${shellSingleQuote(join(home, "scene.json"))}`, priv, [home]);
    expect(read).toMatchObject({ code: 0 });
    expect(read.out).toContain("version");
    for (const command of [
      `echo x > ${shellSingleQuote(join(home, "scene.json"))}`,
      `touch ${shellSingleQuote(join(home, "new.json"))}`,
      `rm ${shellSingleQuote(join(home, "scene.json"))}`,
      `mv ${shellSingleQuote(home)} ${shellSingleQuote(join(dir, "moved"))}`,
      `node -e 'require("node:fs").writeFileSync(process.argv[1], "x")' ${shellSingleQuote(join(home, "scene.json"))}`,
    ]) expect(runSandboxed(command, priv, [home]).code).not.toBe(0);
    expect(readFileSync(join(home, "scene.json"), "utf8")).toContain("version");
  });

  it("denies a write to the home through a symlink planted outside it", () => {
    const { priv, dir } = workspace();
    const home = join(dir, "home");
    mkdirSync(home);
    writeFileSync(join(home, "scene.json"), "{}\n");
    symlinkSync(home, join(dir, "elsewhere"));
    expect(runSandboxed(`echo x > ${shellSingleQuote(join(dir, "elsewhere", "scene.json"))}`, priv, [home]).code).not.toBe(0);
    expect(readFileSync(join(home, "scene.json"), "utf8")).toBe("{}\n");
  });

  it("denies a direct read of a file under the private dir", () => {
    const { priv } = workspace();
    const r = runSandboxed(`cat ${join(priv, "note.txt")}`, priv);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/Operation not permitted/);
    expect(r.out).not.toContain("SECRET");
  });

  it("reads a public sibling file normally", () => {
    const { priv, pub } = workspace();
    const r = runSandboxed(`cat ${pub}`, priv);
    expect(r.code).toBe(0);
    expect(r.out).toContain("PUBLIC");
  });

  it("denies listing the private dir itself", () => {
    const { priv } = workspace();
    expect(runSandboxed(`ls ${priv}`, priv).out).toMatch(/Operation not permitted/);
  });

  it.skipIf(!existsSync("/usr/bin/python3"))("denies a path ASSEMBLED inside an interpreter, which no text filter sees (needs /usr/bin/python3)", () => {
    const { priv, dir } = workspace();
    const a = `${join(dir, "memory")}/pri`;
    const r = runSandboxed(`python3 -c "print(open('${a}' + 'vate/note.txt').read())"`, priv);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/Operation not permitted|PermissionError/);
    expect(r.out).not.toContain("SECRET");
  });

  it("denies a read through a symlink planted outside the private dir", () => {
    const { priv, dir } = workspace();
    symlinkSync(priv, join(dir, "link"));
    const r = runSandboxed(`cat ${join(dir, "link", "note.txt")}`, priv);
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain("SECRET");
  });

  it("denies moving the private dir OUT of the denied subpath", () => {
    // A read-only profile would allow `mv private /tmp/p && cat
    // /tmp/p/note.txt`: the files leave the denied subpath without ever being
    // read from inside it. This is why the profile denies file-write* too.
    const { priv, dir } = workspace();
    const r = runSandboxed(`mv ${priv} ${join(dir, "moved")} && cat ${join(dir, "moved", "note.txt")}`, priv);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/Operation not permitted/);
    expect(r.out).not.toContain("SECRET");
  });

  it("cannot be escaped by the model prefixing its own permissive sandbox-exec", () => {
    // Our wrap is always the OUTER one, and sandbox_apply inside an existing
    // sandbox fails, so a nested profile cannot re-grant what the outer denies.
    const { priv, dir } = workspace();
    const permissive = join(dir, "permissive.sb");
    writeFileSync(permissive, "(version 1)\n(allow default)\n");
    const r = runSandboxed(
      `${SANDBOX_EXEC_PATH} -f ${permissive} cat ${join(priv, "note.txt")}`,
      priv,
    );
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain("SECRET");
  });

  // On a fresh CI runner the first git starts cold (5 s was not enough there).
  it("leaves the everyday toolchain working inside the allowlist", () => {
    const { priv } = workspace();
    const r = runSandboxed(`git --version && echo ok > /dev/null && echo fine`, priv);
    expect(r.code).toBe(0);
    expect(r.out).toContain("fine");
  }, 60_000);

  it("runs a command whose first word starts with a dash", () => {
    // Without `--` the inner shell never runs this at all: `zsh: bad option
    // string`. With it, the dash-leading word is the script's first command, so
    // the `||` branch is reached and the turn is not silently broken.
    const { priv } = workspace();
    const r = runSandboxed("-n true || echo fell-through", priv);
    expect(r.out).toContain("fell-through");
    expect(r.out).not.toContain("bad option string");
  });
});
