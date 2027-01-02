import { afterAll, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLI_LOADED_FILES, policySettings, groupPolicyProblems, PROMPT_FILES, type GroupPolicyEntry, type PolicyPlaces } from "../src/permissions/policy-config.js";
import { configuredPrograms, policyPlaces } from "../src/permissions/policy-places.js";
import { ownerPolicyGroups, parseGroupPolicies } from "../src/config-group-policies.js";
import { resolveGroupPolicy, type GroupPolicySettings } from "../src/permissions/group-policy.js";

// The `groupPolicies` setting: what is accepted, what is refused and in which
// words, and that the presets are the older settings. What each setting does:
// tests/group-policies-sandbox.test.ts (run) and tests/group-policies.test.ts.

const GROUP = "telegram:-100271";
const codes = (entry: GroupPolicyEntry, places?: PolicyPlaces) => groupPolicyProblems(entry, places).map((p) => p.code);

describe("settings that contradict each other", () => {
  it("keeps an existing task_status deny effective on task_progress", () => {
    const entry = { tomoTools: { deny: ["task_status"] } };
    expect(codes(entry)).toEqual([]);
    expect(policySettings(entry).tomoToolsDeny).toEqual(["task_progress"]);
  });

  it.each<[string, GroupPolicyEntry, string, string[]]>([
    ["blocked, unsandboxed shell", { shell: "unsandboxed", apps: true, localhost: true, privateMemory: "blocked" }, "blocked_unsandboxed", ["privateMemory", "shell"]],
    ["the same, the shell from the preset", { preset: "unsandboxed", privateMemory: "blocked" }, "blocked_unsandboxed", ["privateMemory", "shell"]],
    ["blocked, apps", { apps: true }, "blocked_apps", ["privateMemory", "apps"]],
    ["blocked, localhost", { localhost: true }, "blocked_localhost", ["privateMemory", "localhost"]],
    ["apps, sandboxed shell", { apps: true, privateMemory: "not-loaded" }, "apps_need_unsandboxed", ["apps", "shell"]],
    ["apps, no shell", { apps: true, shell: "off", privateMemory: "not-loaded" }, "apps_need_unsandboxed", ["apps", "shell"]],
    ["localhost, no shell", { localhost: true, shell: "off", privateMemory: "not-loaded" }, "localhost_needs_shell", ["localhost", "shell"]],
    ["unsandboxed, apps off", { preset: "unsandboxed", apps: false }, "unsandboxed_apps_off", ["apps", "shell"]],
    ["unsandboxed, localhost off", { preset: "unsandboxed", localhost: false }, "unsandboxed_localhost_off", ["localhost", "shell"]],
    ["unsandboxed, a deny", { preset: "unsandboxed", files: { deny: ["/data/keys"] } }, "unsandboxed_deny", ["files.deny", "shell"]],
    ["unsandboxed, a read list", { preset: "unsandboxed", files: { read: ["/data/a"] } }, "unsandboxed_read", ["files.read", "shell"]],
    ["unsandboxed, a write list", { preset: "unsandboxed", files: { write: ["/data/a"] } }, "unsandboxed_write", ["files.write", "shell"]],
    ["localhost, a deny", { localhost: true, privateMemory: "not-loaded", files: { read: ["/data"], deny: ["/data/keys"] } }, "localhost_deny", ["files.deny", "localhost"]],
    ["a deny over what it is taken from", { files: { write: ["/data/a/b"], deny: ["/data/a"] } }, "deny_swallows", ["files.deny", "files.write"]],
    ["private memory open without the owner preset", { privateMemory: "open" }, "open_needs_owner", ["privateMemory", "preset"]],
    ["the same over another preset", { preset: "unsandboxed", privateMemory: "open" }, "open_needs_owner", ["privateMemory", "preset"]],
    ["the owner preset with a setting", { preset: "owner", shell: "sandboxed" }, "owner_alone", ["preset", "shell"]],
    ["the owner preset with directories", { preset: "owner", files: { deny: ["/data/keys"] } }, "owner_alone", ["preset", "files.read"]],
    ["unsandboxed, MCP servers", { preset: "unsandboxed", mcpServers: ["mail"] }, "unsandboxed_mcp", ["mcpServers", "shell"]],
    ["unsandboxed, no MCP servers", { preset: "unsandboxed", mcpServers: [] }, "unsandboxed_mcp", ["mcpServers", "shell"]],
    ["the owner preset with MCP servers", { preset: "owner", mcpServers: ["mail"] }, "owner_alone", ["preset", "mcpServers"]],
    ["the owner preset with the sub-session switch", { preset: "owner", subsessions: true }, "owner_alone", ["preset", "subsessions"]],
    ["work with nothing to work in", { preset: "work" }, "work_needs_directory", ["preset", "files.write"]],
  ])("%s", (_name, entry, code, settings) => {
    const problem = groupPolicyProblems(entry).find((p) => p.code === code);
    expect(problem, JSON.stringify(codes(entry))).toBeDefined();
    expect(problem!.settings).toEqual(settings);
    // The message names both settings, as the owner writes them, and says what to do.
    for (const name of settings) expect(problem!.message).toContain(name.split(".")[0]);
    expect(problem!.message).toMatch(/\b(Set|Remove|remove|Use|list)\b/);
    // And the file is refused for it.
    expect(parseGroupPolicies({ [GROUP]: entry }, {}, AS_TYPED).ok).toBe(false);
  });

  it("says when a value came from the preset", () => {
    expect(groupPolicyProblems({ preset: "unsandboxed", privateMemory: "blocked" })[0]!.message).toContain('shell "unsandboxed" (from preset "unsandboxed")');
    expect(groupPolicyProblems({ apps: true })[0]!.message).toContain('privateMemory "blocked" (the default)');
  });

  it.each<[string, GroupPolicyEntry]>([
    ["nothing at all", {}],
    ["each preset that stands by itself", { preset: "sandboxed" }],
    ["unsandboxed", { preset: "unsandboxed" }],
    ["owner", { preset: "owner" }],
    ["work in one directory", { preset: "work", files: { write: ["~/Projects/garden"] } }],
    ["no shell, refuse", { shell: "off", outside: "refuse" }],
    ["an MCP server, private memory blocked: the owner's to open", { privateMemory: "blocked", shell: "off", mcpServers: ["weather", "we.ather", "plugin:garden:notes", "claude.ai Notes (beta) für alle"] }],
    ["localhost, said to be not loaded", { localhost: true, privateMemory: "not-loaded" }],
    ["a deny inside a directory", { files: { write: ["~/Projects/garden"], deny: ["~/Projects/garden/keys"] } }],
    ["unsandboxed, refuse", { preset: "unsandboxed", outside: "refuse" }],
    ["less claimed than is held", { privateMemory: "not-loaded" }],
  ])("accepts: %s", (_name, entry) => {
    expect(groupPolicyProblems(entry)).toEqual([]);
  });
});

const AS_TYPED: PolicyPlaces = { home: "/h", tomoHome: "/h/.tomo", workspaceDir: "/h/.tomo/workspace", closed: [], readOnly: [], runsLater: [], real: (p) => p };

// From here on the tests make real directories, under node_modules/.cache.

const cache = join(process.cwd(), "node_modules", ".cache");
mkdirSync(cache, { recursive: true });
const ROOT = realpathSync.native(mkdtempSync(join(cache, "tomo-policy-config-")));
const HOME = join(ROOT, "home");
for (const dir of [
  ".tomo/workspace/memory/private", ".tomo/workspace/notes", ".tomo/data", ".ssh", ".config/gh", ".config/fish",
  "Library/LaunchAgents", "Library/Mobile Documents/garden", "Projects/garden/keys", "Projects/tool", "bin", "go/bin",
]) mkdirSync(join(HOME, dir), { recursive: true });
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const places = (over: Partial<Parameters<typeof policyPlaces>[0]> = {}) => policyPlaces({
  home: HOME, tomoHome: join(HOME, ".tomo"), workspaceDir: join(HOME, ".tomo", "workspace"), dataDirs: [join(HOME, ".tomo", "data")],
  installDir: join(HOME, "Projects", "tool"), ...over,
});
const write = (path: string) => codes({ files: { write: [path] } }, places());
const read = (path: string) => codes({ files: { read: [path] } }, places());
const caseBlind = (() => { try { return realpathSync.native(join(HOME, "PROJECTS")) !== ""; } catch { return false; } })();

describe("directories a group may not be given", () => {
  it.each([
    "~/Library/LaunchAgents", "~/Library", "~/Library/Application Support/x", "/Library/LaunchDaemons",
    "~/.zshrc", "~/.zshenv", "~/.bash_profile", "~/.config/fish", "~/.config", "~/.gitconfig", "~/.vscode/extensions", "~/.hammerspoon",
    "~/bin", "~/go/bin", "~/go", "~/Applications", "/Applications", "/usr/local/bin", "/opt/homebrew", "/opt", "/private/etc", "/private/var/at", "/private",
    "~/Projects/tool", "~/Projects/tool/dist", "~/Projects",
  ])("write, where things are run later: %s", (path) => {
    expect(write(path)).toEqual(["write_runs_later"]);
  });

  it.each(["~/Projects/garden", "~/Library/Mobile Documents/garden", "/private/tmp/x", "/Volumes/disk/project", "~/Projects/not-there-yet"])("write, fine: %s", (path) => {
    expect(write(path)).toEqual([]);
  });

  it("what config.json has Tomo run counts too, with the rest of its package", () => {
    const run = join(HOME, "Servers");
    for (const dir of ["pkg/server", "pkg/lib", "plain", "script", "py", "cd", "loader", "imsg", "agent", "plugin", "data"]) mkdirSync(join(run, dir), { recursive: true });
    writeFileSync(join(run, "pkg", "package.json"), "{}");
    const file = {
      plugins: ["~/Servers/plugin"],
      mcpServers: { a: { command: "node", args: [join(run, "pkg/server/index.js"), `--import=${run}/loader/x.mjs`, join(run, "data")], env: { PYTHONPATH: join(run, "py") } }, b: { command: "bash", args: ["-c", `cd ${run}/cd && ./go`] } },
      acp: { roots: ["~/Servers/data"], agents: { x: { command: "~/Servers/agent/x" } } },
      continuityScript: { path: "~/Servers/script/c.sh" },
      channels: { imessage: { cliPath: `${run}/imsg/imsg`, token: "~/Servers/plain/t" } },
    };
    const at = places({ runs: configuredPrograms(file, {}, HOME) });
    const writable = (dir: string) => codes({ files: { write: [`~/Servers/${dir}`] } }, at).length === 0;
    const all = ["pkg/server", "pkg/lib", "pkg", "script", "py", "cd", "loader", "imsg", "agent", "plugin", "data", "plain"];
    expect(all.filter(writable)).toEqual(["plain"]);
    const runsOf = (args: string[], env: NodeJS.ProcessEnv = {}) => configuredPrograms({ mcpServers: { x: { command: "node", args } } }, env, HOME);
    expect(runsOf(["${MCP_DIR}/s.py"], { MCP_DIR: "/data/garden" })).toEqual(["/data/garden"]);
    expect(runsOf(["-I/data/inc/x.py"])).toEqual(["/data/inc"]);
    // A link on the way, and the package it leads to.
    writeFileSync(join(run, "pkg", "server", "index.js"), "");
    symlinkSync(join(run, "pkg", "server", "index.js"), join(run, "plain", "s.js"));
    expect(codes({ files: { write: ["~/Servers/plain"] } }, places({ runs: runsOf([join(run, "plain", "s.js")]) }))).toEqual(["write_runs_later"]);
    // Lists, and names with spaces inside a longer argument.
    for (const dir of ["one", "two", "My Srv"]) mkdirSync(join(run, dir), { recursive: true });
    writeFileSync(join(run, "My Srv", "s.js"), "");
    expect(runsOf([`${run}/one:${run}/two`])).toEqual([join(run, "one"), join(run, "two")]);
    expect(runsOf([`${run}/one|${run}/two`])).toEqual([join(run, "one"), join(run, "two")]);
    expect(runsOf([`${run}/one,${run}/two`])).toEqual([join(run, "one"), join(run, "two")]);
    for (const arg of [`--import=${run}/My Srv/s.js`, `cd '${run}/My Srv' && ./go`, `cd "${run}/My Srv"; ./go`, `node ${run}/My Srv/s.js --port 1`]) expect(runsOf([arg]), arg).toEqual([join(run, "My Srv")]);
    expect(runsOf([join(run, "plain", "s.js")]).sort()).toEqual([join(run, "pkg"), join(run, "plain", "s.js")]);
    // A file lying in the home directory is that file, not the home directory.
    mkdirSync(join(HOME, "My Servers"), { recursive: true });
    writeFileSync(join(HOME, "My Servers", "s.js"), "");
    const beside = configuredPrograms({ mcpServers: { x: { command: "x", args: ["--db", "~/notes.db", "--env-file=~/mcp.env", "~/My Servers/s.js"], env: { HOME } } } }, {}, HOME);
    expect(beside).toEqual([join(HOME, "notes.db"), join(HOME, "mcp.env"), join(HOME, "My Servers")]);
    expect(codes({ files: { write: ["~/Projects/garden"] } }, places({ runs: beside }))).toEqual([]);
    expect(configuredPrograms({}, { TOMO_CONTINUITY_SCRIPT: "/data/c/run.sh" }, HOME)).toEqual(["/data/c"]);
  });

  it("a dotfiles folder is where the start-up files it holds are run from", () => {
    const home = join(ROOT, "home2");
    for (const dir of ["dotfiles/zsh", "agents-kept", "dot2/fish", "tools", "Projects", ".config", "Library", "bin", "late"]) mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, "dotfiles", "zsh", "zshrc"), "");
    symlinkSync(join(home, "dotfiles", "zsh", "zshrc"), join(home, ".zshrc"));
    symlinkSync("../dot2/fish", join(home, ".config", "fish"));
    symlinkSync(join(home, "agents-kept"), join(home, "Library", "LaunchAgents"));
    symlinkSync(join(home, "tools", "run"), join(home, "bin", "run")); // not there yet: it runs once it is
    const at = policyPlaces({ home, tomoHome: join(home, ".tomo"), workspaceDir: join(home, ".tomo", "workspace"), dataDirs: [], installDir: "/data/tomo" });
    const writable = (dir: string) => codes({ files: { write: [join(home, dir)] } }, at).length === 0;
    expect(["dotfiles", "dotfiles/zsh", ".zshrc", "dot2", "dot2/fish", "agents-kept", "tools", "Projects", "late"].filter(writable)).toEqual(["Projects", "late"]);
  });

  it("every link on the way counts, those deep in a hidden folder too, and a broken one blocks nothing else", () => {
    const home = join(ROOT, "home3");
    for (const dir of ["dot", "store", "deep", "Projects", ".hammerspoon/lib/a", ".config/locked"]) mkdirSync(join(home, dir), { recursive: true });
    for (const file of ["store/zshrc", "deep/p.lua"]) writeFileSync(join(home, file), "");
    symlinkSync(join(home, "dot", "zshrc"), join(home, ".zshrc"));
    symlinkSync(join(home, "store", "zshrc"), join(home, "dot", "zshrc"));
    // In a hidden folder that is a link itself.
    renameSync(join(home, ".hammerspoon"), join(home, "hs"));
    symlinkSync(join(home, "hs"), join(home, ".hammerspoon"));
    symlinkSync(join(home, "deep", "p.lua"), join(home, "hs", "lib", "a", "p.lua"));
    symlinkSync(join(home, ".loop"), join(home, ".loop"));
    symlinkSync("/", join(home, ".root")); // as Wine's z: drive; no reason to refuse everything
    for (const dir of ["skill", "g2/bin", ".tomo/workspace/.claude/skills"]) mkdirSync(join(home, dir), { recursive: true });
    symlinkSync(join(home, "skill"), join(home, ".tomo", "workspace", ".claude", "skills", "s"));
    symlinkSync(join(home, "g2"), join(home, "go"));
    chmodSync(join(home, ".config", "locked"), 0);
    const writable = (deep: boolean) => {
      const at = policyPlaces({ home, tomoHome: join(home, ".tomo"), workspaceDir: join(home, ".tomo", "workspace"), dataDirs: [], installDir: "/data/tomo", deep });
      return ["dot", "store", "hs", "skill", "g2", "deep", "Projects"].filter((dir) => codes({ files: { write: [join(home, dir)] } }, at).length === 0);
    };
    expect(writable(true)).toEqual(["Projects"]);
    // The link to `/` is not gone into: what is found lies in this home, not all over the disk.
    const found = policyPlaces({ home, tomoHome: join(home, ".tomo"), workspaceDir: join(home, ".tomo", "workspace"), dataDirs: [], installDir: home, deep: true }).runsLater;
    expect(found.filter((p) => !p.startsWith(home) && !p.endsWith("/AGENTS.md") /* this checkout's own, above the fixture */)).toEqual([]);
    expect(writable(false)).toEqual(["deep", "Projects"]);
    chmodSync(join(home, ".config", "locked"), 0o700);
  });

  it("a very large hidden folder does not hide a link in the next one", () => {
    const home = join(ROOT, "home4");
    for (const dir of [".a-large", ".z", "kept"]) mkdirSync(join(home, dir), { recursive: true });
    for (let i = 0; i < 60; i++) writeFileSync(join(home, ".a-large", String(i)), "");
    writeFileSync(join(home, "kept", "init"), "");
    symlinkSync(join(home, "kept", "init"), join(home, ".z", "init"));
    const at = policyPlaces({ home, tomoHome: join(home, ".tomo"), workspaceDir: join(home, ".tomo", "workspace"), dataDirs: [], installDir: "/data/tomo", deep: true, lookAt: 50 });
    expect(codes({ files: { write: [join(home, "kept")] } }, at)).toEqual(["write_runs_later"]);
  });

  it("sign-ins: each of them", () => {
    for (const name of [".aws", ".azure", ".config/gcloud", ".kube", ".docker/config.json", ".npmrc", ".pypirc", ".gnupg", ".codex", ".claude", ".git-credentials", ".config/git/credentials", ".netrc", ".config/gh"]) {
      expect(read(`~/${name}`), name).toEqual(["path_closed"]);
    }
  });

  it("judges where a path leads, not its name", () => {
    symlinkSync(join(HOME, "Library", "LaunchAgents"), join(HOME, "Projects", "garden", "agents"));
    symlinkSync(join(HOME, "Library"), join(HOME, "Projects", "lib"));
    expect(write("~/Projects/garden/agents")).toEqual(["write_runs_later"]);
    expect(write("~/Projects/lib/LaunchAgents")).toEqual(["write_runs_later"]);
    expect(write("~/Projects/lib/not-there-yet")).toEqual(["write_runs_later"]);
    symlinkSync(join(ROOT, "nowhere"), join(HOME, "Projects", "dangling"));
    expect(write("~/Projects/dangling")).toEqual(["path_unresolved"]);
    symlinkSync(join(HOME, ".ssh"), join(HOME, "Projects", "keys"));
    expect(read("~/Projects/keys")).toEqual(["path_closed"]);
    symlinkSync(HOME, join(ROOT, "other-home"));
    expect(read(join(ROOT, "other-home"))).toEqual(["path_home"]);
  });

  it("and not its case or its other names", () => {
    for (const path of ["~/library/launchagents", "~/LIBRARY/LaunchAgents", "~/.ZSHRC", "~/.zſhrc", "/LIBRARY/launchdaemons"]) expect(write(path), path).toEqual(["write_runs_later"]);
    for (const path of ["~/.SSH", "~/.config/GH"]) expect(read(path), path).toEqual(["path_closed"]);
    if (caseBlind) expect(write("~/projects/TOOL")).toEqual(["write_runs_later"]);
    expect(write(`/System/Volumes/Data${HOME}/Library/LaunchAgents`)).toHaveLength(1);
    for (const path of ["/.vol/1/2", `/.nofollow${HOME}/.ssh`, " ~/Projects/garden", "Projects/garden", "~/Projects/../.ssh", ""]) expect(read(path), path).toEqual(["path_form"]);
  });

  it.each([["~", "path_home"], [HOME, "path_home"], [ROOT, "path_home"], ["/", "path_home"], ["~/.tomo", "path_tomo"], ["~/.tomo/data", "path_tomo"], ["~/.tomo/config.json", "path_tomo"],
    ["~/.tomo/workspace/secrets", "path_closed"], ["~/.tomo/workspace/memory/private", "path_closed"],
    ["~/.ssh", "path_closed"], ["~/Library/Keychains", "path_closed"], ["~/.config/gh", "path_closed"], ["~/.netrc", "path_closed"], ["~/.claude/projects", "path_closed"]])(
    "never, to read either: %s", (path, code) => {
      expect(read(path)).toEqual([code]);
      expect(write(path)).toEqual([code]);
    });

  it("nor, to write, what is loaded into every session: the same names the file tools and the shell are held to", () => {
    for (const name of [...CLI_LOADED_FILES, ...PROMPT_FILES, "soul.MD"]) expect(write(`~/.tomo/workspace/${name}`), name).toEqual(["path_read_only"]);
    for (const path of ["~/Projects/garden/.claude", "~/Projects/garden/.CLAUDE/skills", "~/.tomo/workspace/repo/.claude", "~/Projects/garden/.claude/worktrees", "~/Projects/garden/.claude/worktrees/a/.claude"]) expect(write(path), path).toEqual(["path_read_only"]);
    expect(write("~/Projects/garden/.claude/worktrees/a")).toEqual([]);
    expect(read("~/Projects/garden/.claude")).toEqual([]);
  });

  it("a directory above a sign-in may be read (the sign-in stays closed), and the workspace is written but for its fixed parts", () => {
    expect(read("~/.config")).toEqual([]);
    expect(write("~/.tomo/workspace/notes")).toEqual([]);
    for (const path of ["memory", "home", ".claude", ".git", ".mcp.json"]) expect(write(`~/.tomo/workspace/${path}`), path).toEqual(["path_read_only"]);
  });

  it("a deny names the real place, and not Tomo's memory", () => {
    const deny = (path: string) => codes({ files: { read: ["~/Projects"], deny: [path] } }, places());
    expect(deny("~/Projects/garden/keys")).toEqual([]);
    expect(deny("~/Projects/lib")).toEqual(["deny_through_link"]);
    expect(deny("~/Projects")).toEqual(["deny_swallows"]);
    expect(deny("~/Projects/dangling")).toEqual(["path_unresolved"]);
    for (const path of ["~/.tomo/workspace/.claude/skills/x", "~/.tomo/workspace/.claude", "~/.tomo/workspace/SOUL.md", "~/.tomo/workspace/soul.md"]) expect(deny(path), path).toEqual(["deny_loaded"]);
    expect(deny("~/.tomo/workspace/notes")).toEqual([]);
    for (const path of ["~/.tomo/workspace/memory", "~/.tomo/workspace/memory/x.md", "~/.tomo/workspace"]) expect(deny(path), path).toEqual(["deny_memory"]);
  });
});

describe("the setting as a whole", () => {
  const parse = (raw: unknown, older = {}) => parseGroupPolicies(raw, older, places());
  const problems = (raw: unknown, older = {}) => { const r = parse(raw, older); return r.ok ? [] : r.problems; };

  it("absent is none; null, a misspelling and a wrong type are mistakes", () => {
    expect(parse(undefined)).toEqual({ ok: true, policies: {} });
    for (const raw of [null, [], "x", { [GROUP]: null }, { [GROUP]: { denny: [] } }, { [GROUP]: { files: { denied: ["/x"] } } }, { [GROUP]: { shell: "none" } }, { [GROUP]: { localhost: "off" } }, { [GROUP]: { preset: "trusted" } }, { "dm:alex": {} }]) {
      expect(problems(raw), JSON.stringify(raw)).not.toEqual([]);
    }
  });

  it("an MCP server is one server's name; Tomo's own tools are none", () => {
    for (const name of ["*", "mcp__*", " ", "mail ", "a,b", "a\nb"]) expect(problems({ [GROUP]: { mcpServers: [name] } })[0], name).toContain("by its name");
    expect(problems({ [GROUP]: { mcpServers: ["tomo-internal"] } })[0]).toContain("Tomo's own tools");
    for (const mcpServers of ["mail", true, [""], { mail: true }]) expect(problems({ [GROUP]: { mcpServers } }), JSON.stringify(mcpServers)).not.toEqual([]);
  });

  it("a key no chat can have is a mistake, not a policy for nobody", () => {
    for (const key of [`${GROUP} `, "telegram:-foo", "telegram:-", "imessage:;+;", "imessage:any;+;", "imessage:any;+;a b"]) expect(problems({ [key]: {} }), key).toHaveLength(1);
    expect(problems({ "imessage:any;+;abc123": {} })).toEqual([]);
  });

  it("one bad entry refuses the lot, and is named", () => {
    const all = problems({ "telegram:-1": {}, [GROUP]: { apps: true } });
    expect(all.length).toBeGreaterThan(0);
    for (const p of all) expect(p).toContain(GROUP);
  });

  it("a group named here and in an older setting is refused, whichever is stricter", () => {
    for (const entry of [{}, { preset: "unsandboxed" }, { shell: "off" }]) {
      expect(problems({ [GROUP]: entry }, { groupSandbox: { groups: { [GROUP]: {} } } })[0]).toContain("groupSandbox");
      expect(problems({ [GROUP]: entry }, { groupShellAllowlist: [GROUP] })[0]).toContain("groupShellAllowlist");
      expect(problems({ [GROUP]: entry }, { groupFullAccess: [GROUP] })[0]).toContain("groupFullAccess");
      expect(problems({ [GROUP]: entry }, { groupSandbox: { groups: { "telegram:-2": {} } }, groupFullAccess: ["telegram:-3"] })).toEqual([]);
    }
  });

  it("only the owner preset makes a group the owner's equal", () => {
    const r = parse({ [GROUP]: { preset: "owner" }, "telegram:-2": { preset: "unsandboxed" } });
    expect(r.ok && ownerPolicyGroups(r.policies)).toEqual([GROUP]);
  });
});

describe("a preset is the older setting by another name", () => {
  const D = { extraRead: [], extraWrite: [], unsandboxed: false };
  const sandbox = (over: object): GroupPolicySettings => ({ groupSandbox: { groups: { [GROUP]: { ...D, ...over } } } });
  /** `checked` apart, which closes more and opens nothing. */
  const resolved = (settings: GroupPolicySettings) => {
    const { own, barred } = resolveGroupPolicy(GROUP, settings);
    const bare = (a: typeof own) => ({ ...a, files: { ...a.files, checked: undefined } });
    return { own: bare(own), barred: bare(barred) };
  };
  it.each<[string, GroupPolicyEntry, GroupPolicySettings]>([
    ["sandboxed", { preset: "sandboxed" }, {}],
    ["an empty entry", {}, {}],
    ["sandboxed with directories", { preset: "sandboxed", files: { read: ["/r"], write: ["/w"] } }, sandbox({ extraRead: ["/r"], extraWrite: ["/w"] })],
    ["work", { preset: "work", files: { write: ["/w"] } }, sandbox({ extraWrite: ["/w"] })],
    ["unsandboxed", { preset: "unsandboxed" }, sandbox({ unsandboxed: true })],
    ["unsandboxed, the allowlist", { preset: "unsandboxed" }, { groupShellAllowlist: [GROUP] }],
  ])("%s", (_name, entry, older) => {
    expect(resolved({ groupPolicies: { [GROUP]: entry } })).toEqual(resolved(older));
  });

  it("owner, as config.ts hands it on: with the group added to groupFullAccess, and not without", () => {
    const policies = { [GROUP]: { preset: "owner" } as const };
    expect(resolved({ groupPolicies: policies, groupFullAccess: [GROUP] })).toEqual(resolved({ groupFullAccess: [GROUP] }));
    expect(resolved({ groupPolicies: policies })).toEqual(resolved({}));
  });
});

it("the check can be bundled for a browser: it imports nothing", () => {
  expect(readFileSync(new URL("../src/permissions/policy-config.ts", import.meta.url), "utf8")).not.toMatch(/^import\b|\brequire\(|import\(/m);
});
