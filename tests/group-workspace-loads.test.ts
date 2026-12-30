import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GateDecision } from "../src/runtime/tool-gate.js";

// What is loaded from the workspace outside every tool call, where a group may
// write: the `.mcp.json` the CLI starts servers from, and the links that lead
// to the places a group is kept out of. Run under the real sandbox-exec (macOS).
//
// A test here waits on the sandboxed shell it starts, a call that blocks and
// has 40 s of its own: 0.04 to 0.5 s as a rule, and seconds when the machine
// is busy starting other processes. A test's limit is twice one shell's.
vi.setConfig({ testTimeout: 80_000 });

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const base = path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "tomo-loads (x) ")));
  const tomoHome = path.join(root, "home", ".tomo");
  return { root, tomoHome, ws: path.join(tomoHome, "workspace") };
});
vi.mock("../src/config.js", () => ({ config: { workspaceDir: fx.ws, tomoHome: fx.tomoHome, sessionsDir: join(fx.tomoHome, "data", "sessions") } }));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: join(fx.ws, "memory"), PRIVATE_MEMORY_DIR: join(fx.ws, "memory", "private"), HOME_SCENE_DIR: join(fx.ws, "home"), PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { privateMemoryGate } = await import("../src/agent/private-memory-guard.js");
const { claudeToolCall } = await import("../src/agent/claude-tool-call.js");
const { groupPathDenial, groupPathPolicy } = await import("../src/agent/group-fs-policy.js");
const { sandboxedBashCommand, SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } = await import("../src/agent/bash-sandbox.js");
const { sandboxRunsHere } = await import("./helpers/sandbox-exec.js");
const { forgetOwnerInstructions, MAX_NAMES, MEMO_MS, ownerInstructionsWalked } = await import("../src/agent/owner-instructions.js");
const runs = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);

const put = (path: string, body: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };
beforeEach(() => {
  // The owner's instruction files are kept for MEMO_MS per workspace, and this one's path is the same for every test.
  forgetOwnerInstructions();
  rmSync(join(fx.root, "home"), { recursive: true, force: true });
  mkdirSync(fx.ws, { recursive: true });
});
afterAll(() => rmSync(fx.root, { recursive: true, force: true }));

const gate = (tool: string, input: Record<string, unknown>) => privateMemoryGate("telegram:-100555", () => "group-session")(claudeToolCall(tool, input)) as GateDecision;
const sh = (script: string) => {
  const d = gate("Bash", { command: script });
  if (!d.allow) throw new Error(d.reason);
  const r = spawnSync("/bin/bash", ["-c", (d.rewrite as { command: string }).command], { encoding: "utf8", cwd: fx.ws, timeout: 40_000 });
  return r.stdout + r.stderr;
};

describe(".mcp.json", () => {
  const names = [".mcp.json", ".MCP.json", ".mcp.jſon", ".Mcp.JſON"];

  it("is not a group's to write, in any spelling the disk opens it by", () => {
    for (const name of names) for (const tool of ["Write", "Edit"]) expect(gate(tool, { file_path: join(fx.ws, name), content: "{}" }).allow, name).toBe(false);
    expect(gate("Write", { file_path: ".mcp.json", content: "{}" }).allow).toBe(false);
    for (const name of ["x.mcp.json", ".mcp.json.txt", "notes/.mcp.json"]) expect(gate("Write", { file_path: join(fx.ws, name), content: "{}" }).allow, name).toBe(true);
  });

  it.skipIf(!runs)("nor its shell's: written, moved, linked or copied there, and an owner's own is left as it is", () => {
    for (const name of names) {
      for (const script of [`echo {} > '${name}'`, `echo {} > a.json; mv a.json '${name}'`, `echo {} > a.json; ln a.json '${name}'`, `echo {} > a.json; cp -c a.json '${name}'`, `mkdir d; echo {} > 'd/${name}'; mv d/* d/.m* . `]) sh(script);
      expect(existsSync(join(fx.ws, name)), name).toBe(false);
    }
    expect(existsSync(join(fx.ws, ".mcp.json"))).toBe(false);
    put(join(fx.ws, ".mcp.json"), "{}");
    sh("echo x > .mcp.json; rm -f .mcp.json; mv .mcp.json b.json; cat .mcp.json");
    expect(readFileSync(join(fx.ws, ".mcp.json"), "utf8")).toBe("{}");
    expect(sh("echo ok > other.json; cat other.json .mcp.json")).toBe("ok\n{}");
  });
});

describe("git that the CLI runs itself, outside the sandbox", () => {
  it("no worktree for the turn or for a subagent; a plain subagent as ever", () => {
    for (const tool of ["EnterWorktree", "ExitWorktree"]) expect(gate(tool, {}).allow, tool).toBe(false);
    for (const isolation of ["worktree", "remote", ""]) expect(gate("Agent", { prompt: "x", isolation }).allow).toBe(false);
    expect(gate("Task", { prompt: "x", isolation: "worktree" }).allow).toBe(false);
    expect(gate("Agent", { prompt: "x" }).allow).toBe(true);
  });

  it("the workspace's own .git is not a group's to make or change; a repository in a folder is", () => {
    for (const file of [".git/config", ".GIT/hooks/post-checkout", ".git"]) expect(gate("Write", { file_path: join(fx.ws, file), content: "x" }).allow, file).toBe(false);
    expect(gate("Write", { file_path: join(fx.ws, "repo", ".git", "config"), content: "x" }).allow).toBe(true);
    if (!runs) return;
    sh("git init -q .; mkdir .GIT; mkdir g; mv g .git; echo 'gitdir: g' > .git; echo 'gitdir: g' > .GiT");
    expect(existsSync(join(fx.ws, ".git"))).toBe(false);
    put(join(fx.ws, ".git", "config"), "own\n");
    sh("echo x >> .git/config; mkdir -p .git/hooks; mv .git g2");
    expect(readFileSync(join(fx.ws, ".git", "config"), "utf8")).toBe("own\n");
    expect(existsSync(join(fx.ws, ".git", "hooks"))).toBe(false);
    expect(sh("mkdir repo && git init -q repo && cd repo && git config user.name a && git config user.email a@example.com && echo x > f && git add f && git commit -qm one && git log --format=%s")).toContain("one");
  }, 60_000); // Apple's git, the first time in a fresh temp folder, has xcodebuild find the SDK: seconds
});

describe.skipIf(!runs)("a link on the way to a closed place cannot be replaced", () => {
  const NOTE = "SECRET\n";
  it.each([
    ["memory, linked inside the workspace", "notes/memory", "notes/memory"],
    ["memory, by way of a second link", "notes/hop", "notes/memory"],
  ])("%s", (_name, first, end) => {
    put(join(fx.ws, end, "private", "n.md"), NOTE);
    symlinkSync(join(fx.ws, first), join(fx.ws, "memory"));
    if (first !== end) symlinkSync(join(fx.ws, end), join(fx.ws, first));
    sh(`rm memory; mkdir -p memory/private; rm ${first}; mkdir -p ${first}/private; mv notes n2`);
    expect(sh(`cat ${end}/private/n.md n2/memory/private/n.md`)).not.toContain("SECRET");
    expect(readFileSync(join(fx.ws, "memory", "private", "n.md"), "utf8")).toBe(NOTE);
  });

  it(".claude: no settings of the group's own in its place", () => {
    mkdirSync(join(fx.ws, "conf"), { recursive: true });
    symlinkSync(join(fx.ws, "conf"), join(fx.ws, ".claude"));
    sh("rm .claude; mkdir .claude; echo {} > .claude/settings.json; echo {} > conf/settings.json");
    expect(existsSync(join(fx.ws, ".claude", "settings.json"))).toBe(false);
  });
});

describe("what is read into the owner's own sessions", () => {
  const loaded = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.local.md", "SOUL.md", "AGENT.md", "IDENTITY.md", "CONTINUITY.md"];
  const spelled = [...loaded, "claude.md", "Claude.MD", "CLAUDE.LOCAL.md", "agents.md", "ſoul.md"];

  it("is not a group's to write at the workspace's root, in any spelling; another name is", () => {
    for (const name of spelled) for (const tool of ["Write", "Edit"]) expect(gate(tool, { file_path: join(fx.ws, name), content: "x" }).allow, name).toBe(false);
    for (const name of ["sub/SOUL.md", "NOTES.md", "CLAUDE.md.txt"]) expect(gate("Write", { file_path: join(fx.ws, name), content: "x" }).allow, name).toBe(true);
    // Reading them is as it was.
    expect(gate("Read", { file_path: join(fx.ws, "SOUL.md") }).allow).toBe(true);
  });

  it.skipIf(!runs)("nor its shell's, however it gets there; an owner's own stays as it is", () => {
    for (const name of spelled) sh(`echo x > '${name}'; echo x > a; mv a '${name}'; echo x > a; ln a '${name}'; cp -c a '${name}'`);
    for (const name of loaded) expect(existsSync(join(fx.ws, name)), name).toBe(false);
    for (const name of loaded) put(join(fx.ws, name), "own\n");
    sh(loaded.map((name) => `echo x >> ${name}; rm -f ${name}; mv ${name} gone-${name}; sed -i '' s/own/x/ ${name}`).join("; "));
    for (const name of loaded) expect(readFileSync(join(fx.ws, name), "utf8"), name).toBe("own\n");
    expect(sh("cat SOUL.md; mkdir -p sub; echo y > sub/SOUL.md; cat sub/SOUL.md")).toBe("own\ny\n");
  }, 60_000);

  it("where one of them is a link, what it leads to is closed, there yet or not", () => {
    put(join(fx.ws, "docs", "c.md"), "own\n");
    symlinkSync(join(fx.ws, "docs", "c.md"), join(fx.ws, "docs", "hop"));
    symlinkSync(join(fx.ws, "docs", "hop"), join(fx.ws, "CLAUDE.md"));
    symlinkSync("docs/later.json", join(fx.ws, ".mcp.json"));
    for (const path of ["docs/c.md", "docs/later.json"]) expect(gate("Write", { file_path: join(fx.ws, path), content: "x" }).allow, path).toBe(false);
    expect(gate("Write", { file_path: join(fx.ws, "docs", "other.md"), content: "x" }).allow).toBe(true);
    if (!runs) return;
    sh("echo x > docs/c.md; echo {} > docs/later.json; rm docs/hop; echo x > docs/hop; echo ok > docs/other.md");
    expect(readFileSync(join(fx.ws, "CLAUDE.md"), "utf8")).toBe("own\n");
    expect(existsSync(join(fx.ws, "docs", "later.json"))).toBe(false);
    expect(readFileSync(join(fx.ws, "docs", "other.md"), "utf8")).toBe("ok\n");
  });

  it("above the workspace too, where a group was given the directory", () => {
    const base = { privateDir: join(fx.ws, "memory", "private"), homeSceneDir: join(fx.ws, "home"), dataDirs: [], userHome: "/nowhere", workspaceDir: fx.ws, tempDirs: [] };
    const files = (extraWrite: string[]) => groupPathPolicy({ ...base, entry: { extraRead: [], extraWrite } }).writeDenyFiles!;
    expect(files([])).not.toContain(join(fx.root, "CLAUDE.md"));
    const given = files([fx.root]);
    for (const dir of [fx.root, join(fx.root, "home"), fx.tomoHome, fx.ws]) for (const name of ["CLAUDE.md", "AGENTS.md", ".mcp.json"]) expect(given, dir).toContain(join(dir, name));
    expect(given).not.toContain(join(dirname(fx.root), "CLAUDE.md"));
  });

  it("above where a linked workspace really lies, where a group was given that directory", () => {
    const real = join(fx.root, "home", "disk", "tomo", "ws");
    mkdirSync(real, { recursive: true });
    rmSync(fx.ws, { recursive: true });
    symlinkSync(real, fx.ws);
    const given = join(fx.root, "home", "disk");
    const policy = groupPathPolicy({
      privateDir: join(fx.ws, "memory", "private"), homeSceneDir: join(fx.ws, "home"), dataDirs: [], userHome: "/nowhere", workspaceDir: fx.ws, tempDirs: [],
      entry: { extraRead: [], extraWrite: [given] },
    });
    const denial = (path: string) => groupPathDenial("Write", { file_path: path, content: "x" }, fx.ws, policy);
    for (const dir of [given, dirname(real), real]) for (const name of ["CLAUDE.md", "AGENTS.md", ".mcp.json"]) expect(denial(join(dir, name)), join(dir, name)).toContain("never writable");
    expect(denial(join(given, "notes.md"))).toBeNull();
  });
});

describe("an instruction file in a subfolder: the CLI attaches it to an owner's session that reads a file there", () => {
  const names = ["CLAUDE.md", "claude.md", "CLAUDE.local.md", "AGENTS.md", "Agentſ.md", "AGENTS.local.md"];

  it("is not the file tools' to write, at any depth", () => {
    for (const name of names) for (const dir of ["trip", "a/b/c"]) for (const tool of ["Write", "Edit"]) {
      expect(gate(tool, { file_path: join(fx.ws, dir, name), content: "x" }).allow, `${dir}/${name}`).toBe(false);
    }
    expect(gate("Write", { file_path: "trip/CLAUDE.md", content: "x" }).allow).toBe(false);
    for (const path of ["trip/plan.md", "trip/CLAUDE.md.txt", "trip/xCLAUDE.md", "trip/CLAUDE.md/notes.txt"]) expect(gate("Write", { file_path: join(fx.ws, path), content: "x" }).allow, path).toBe(true);
  });

  it.skipIf(!runs)("nor the shell's: written, moved, linked, copied or unpacked there, and an owner's own is left as it is", () => {
    const t = "/private/tmp/tomo-instruction-file-test";
    for (const name of names) {
      sh([
        `mkdir -p trip ${t}`,
        `echo x > 'trip/${name}'`,
        `echo x > trip/a.md; mv trip/a.md 'trip/${name}'`,
        `echo x > trip/b.md; ln trip/b.md 'trip/${name}'`,
        `echo x > trip/c.md; cp -c trip/c.md 'trip/${name}'; cp trip/c.md 'trip/${name}'`,
        `echo x > '${t}/${name}'; mv ${t} trip/moved`,
        `echo x > trip/d.md; tar -cf d.tar -s ',d.md,${name},' -C trip d.md; mkdir -p trip/t; tar -xf d.tar -C trip/t`,
        `rm -rf ${t}`,
      ].join("; "));
    }
    expect(spawnSync("/usr/bin/find", [fx.ws, "-iname", "claude*.md", "-o", "-iname", "agent*.md"], { encoding: "utf8" }).stdout).toBe("");
    put(join(fx.ws, "proj", "CLAUDE.md"), "own\n");
    sh("echo x >> proj/CLAUDE.md; rm -f proj/CLAUDE.md; mv proj/CLAUDE.md proj/b.md; ln proj/CLAUDE.md proj/alias.md; echo x >> proj/alias.md");
    expect(readFileSync(join(fx.ws, "proj", "CLAUDE.md"), "utf8")).toBe("own\n");
    expect(sh("echo ok > proj/notes.md; cat proj/notes.md proj/CLAUDE.md")).toBe("ok\nown\n");
  }, 120_000);
});

describe("a file an instruction file imports with @: the CLI reads it into the owner's session as instructions", () => {
  const imported = ["notes/plan.md", "notes/deep.md", "later/new.md", "proj/sub-notes.md", "data.json"];
  beforeEach(() => {
    put(join(fx.ws, "CLAUDE.md"), "Read these:\n@notes/plan.md\n@later/new.md\n@docs\n@data.json\n");
    put(join(fx.ws, "notes", "plan.md"), "own\n@deep.md\n");
    put(join(fx.ws, "notes", "deep.md"), "own\n");
    put(join(fx.ws, "data.json"), "own\n");
    put(join(fx.ws, "proj", "CLAUDE.md"), "@sub-notes.md\n");
    put(join(fx.ws, "proj", "sub-notes.md"), "own\n");
    // Its import lies outside its folder: moving the folder deeper would point it at another file.
    put(join(fx.ws, "up", "CLAUDE.md"), "@../top.md\n");
    mkdirSync(join(fx.ws, "docs"));
  });

  it("is not the file tools' to write or make, transitively, from a subfolder's CLAUDE.md too, in any spelling; reading is as it was", () => {
    for (const path of [...imported, "NOTES/Plan.md"]) for (const tool of ["Write", "Edit"]) {
      const d = gate(tool, { file_path: join(fx.ws, path), content: "x", old_string: "own", new_string: "x" });
      expect(d.allow, `${tool} ${path}`).toBe(false);
      if (!d.allow) expect(d.reason, path).toContain("never writable");
    }
    expect(gate("Write", { file_path: "notes/plan.md", content: "x" }).allow).toBe(false);
    for (const path of ["notes/other.md", "later/other.md", "docs/a.md", "proj/other.md"]) expect(gate("Write", { file_path: join(fx.ws, path), content: "x" }).allow, path).toBe(true);
    for (const path of imported.filter((p) => p !== "later/new.md")) expect(gate("Read", { file_path: join(fx.ws, path) }).allow, path).toBe(true);
  });

  it("where an import is a link, what it leads to is closed too", () => {
    put(join(fx.ws, "target", "t.md"), "own\n");
    symlinkSync(join(fx.ws, "target", "t.md"), join(fx.ws, "notes", "linked.md"));
    put(join(fx.ws, "notes", "plan.md"), "@linked.md\n");
    expect(gate("Write", { file_path: join(fx.ws, "target", "t.md"), content: "x" }).allow).toBe(false);
    expect(gate("Write", { file_path: join(fx.ws, "target", "u.md"), content: "x" }).allow).toBe(true);
  });

  it("an owner's CLAUDE.md that cannot be read is no failure: the CLI cannot read it either", () => {
    chmodSync(join(fx.ws, "proj", "CLAUDE.md"), 0o000);
    try {
      expect(gate("Write", { file_path: join(fx.ws, "proj", "sub-notes.md"), content: "x" }).allow).toBe(true);
      expect(gate("Write", { file_path: join(fx.ws, "notes", "plan.md"), content: "x" }).allow).toBe(false);
    } finally {
      chmodSync(join(fx.ws, "proj", "CLAUDE.md"), 0o644);
    }
  });

  it.skipIf(!runs)("where an import is a link, the shell cannot write what it leads to, by either name", () => {
    put(join(fx.ws, "target", "t.md"), "own\n");
    symlinkSync(join(fx.ws, "target", "t.md"), join(fx.ws, "notes", "linked.md"));
    put(join(fx.ws, "notes", "plan.md"), "@linked.md\n");
    sh("echo x > target/t.md; echo x >> notes/linked.md; echo x > target/a; mv target/a target/t.md; echo ok > target/u.md");
    expect(readFileSync(join(fx.ws, "target", "t.md"), "utf8")).toBe("own\n");
    expect(readFileSync(join(fx.ws, "target", "u.md"), "utf8")).toBe("ok\n");
  });

  it("above where a linked workspace really lies too", () => {
    const real = join(fx.root, "home", "disk", "tomo", "ws");
    mkdirSync(real, { recursive: true });
    rmSync(fx.ws, { recursive: true });
    symlinkSync(real, fx.ws);
    put(join(fx.root, "home", "disk", "tomo", "CLAUDE.md"), "@shared/style.md\n");
    const policy = groupPathPolicy({ privateDir: join(fx.ws, "memory", "private"), homeSceneDir: join(fx.ws, "home"), dataDirs: [], userHome: "/nowhere", workspaceDir: fx.ws, tempDirs: [], entry: { extraRead: [], extraWrite: [join(fx.root, "home", "disk")] } });
    const denial = (path: string) => groupPathDenial("Write", { file_path: path, content: "x" }, fx.ws, policy);
    expect(denial(join(fx.root, "home", "disk", "tomo", "shared", "style.md"))).toContain("never writable");
    expect(denial(join(fx.root, "home", "disk", "tomo", "shared", "other.md"))).toBeNull();
  });

  it("an import the owner adds to a CLAUDE.md already found is refused at the very next write, transitively, with no walk; one removed is writable again after the next walk", () => {
    const may = (path: string) => gate("Write", { file_path: join(fx.ws, path), content: "x" }).allow;
    const own = readFileSync(join(fx.ws, "CLAUDE.md"), "utf8");
    expect(may("notes/new.md")).toBe(true);
    // No walk can fall due from here on: the clock stands still.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      put(join(fx.ws, "CLAUDE.md"), `${own}@notes/new.md\n`);
      // A new instruction file, by contrast, waits for the walk.
      put(join(fx.ws, "fresh", "CLAUDE.md"), "@f.md\n");
      const d = gate("Write", { file_path: join(fx.ws, "notes", "new.md"), content: "x" });
      expect(d.allow).toBe(false);
      if (!d.allow) expect(d.reason).toContain("never writable");
      expect(may("notes/unrelated.md")).toBe(true);
      expect(may("fresh/f.md")).toBe(true);
      put(join(fx.ws, "notes", "new.md"), "own\n@newer.md\n");
      expect(may("notes/newer.md")).toBe(false);
      put(join(fx.ws, "CLAUDE.md"), own);
      expect(may("notes/new.md")).toBe(false);
      vi.setSystemTime(Date.now() + MEMO_MS);
      for (const path of ["notes/new.md", "notes/newer.md"]) expect(may(path), path).toBe(true);
      expect(may("fresh/f.md")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(!runs)("a shell started after the owner adds an import cannot write it or make what it imports, with no walk", () => {
    sh("true");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      put(join(fx.ws, "notes", "new.md"), "own\n@newer.md\n");
      put(join(fx.ws, "CLAUDE.md"), `${readFileSync(join(fx.ws, "CLAUDE.md"), "utf8")}@notes/new.md\n`);
      sh("echo x > notes/new.md; echo x >> notes/new.md; echo x > a; mv a notes/new.md; echo x > notes/newer.md; echo ok > notes/other.md");
      expect(readFileSync(join(fx.ws, "notes", "new.md"), "utf8")).toBe("own\n@newer.md\n");
      expect(existsSync(join(fx.ws, "notes", "newer.md"))).toBe(false);
      expect(readFileSync(join(fx.ws, "notes", "other.md"), "utf8")).toBe("ok\n");
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  it("an instruction file made unreadable keeps what it imported, a new import included, until the next walk reads it as the CLI does", () => {
    const may = (path: string) => gate("Write", { file_path: join(fx.ws, path), content: "x" }).allow;
    expect(may("notes/new.md")).toBe(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      put(join(fx.ws, "CLAUDE.md"), `${readFileSync(join(fx.ws, "CLAUDE.md"), "utf8")}@notes/new.md\n`);
      expect(may("notes/new.md")).toBe(false);
      chmodSync(join(fx.ws, "CLAUDE.md"), 0o000);
      for (const path of ["notes/new.md", "notes/plan.md", "notes/deep.md"]) expect(may(path), path).toBe(false);
      expect(may("notes/other.md")).toBe(true);
      // The walk reads nothing there, as the CLI does not: it loads none of them.
      vi.setSystemTime(Date.now() + MEMO_MS);
      for (const path of ["notes/new.md", "notes/plan.md"]) expect(may(path), path).toBe(true);
    } finally {
      vi.useRealTimers();
      chmodSync(join(fx.ws, "CLAUDE.md"), 0o644);
    }
  });

  it.skipIf(!runs)("a token too long to be a path withholds no shell: it is dropped", () => {
    put(join(fx.ws, "CLAUDE.md"), `@${"b/".repeat(700)}x.md\n@notes/plan.md\n`);
    expect(gate("Bash", { command: "true" }).allow).toBe(true);
    expect(gate("Write", { file_path: join(fx.ws, "notes", "plan.md"), content: "x" }).allow).toBe(false);
  });

  it("when the set cannot be told, the shell and the file tools say why, and the shell's withholding is logged once", async () => {
    const { log } = await import("../src/logger.js");
    const warn = vi.mocked(log.warn);
    put(join(fx.ws, "CLAUDE.md"), Array.from({ length: MAX_NAMES + 1 }, (_, i) => `@i/${i}.md`).join("\n"));
    const why = `more than ${MAX_NAMES} names after an @`;
    warn.mockClear();
    for (let i = 0; i < 2; i++) {
      const bash = gate("Bash", { command: "true" });
      expect(bash.allow).toBe(false);
      if (!bash.allow) expect(bash.reason).toContain(why);
    }
    const write = gate("Write", { file_path: join(fx.ws, "notes", "other.md"), content: "x" });
    if (!write.allow) expect(write.reason).toContain(why);
    expect(write.allow).toBe(false);
    if (runs) expect(warn.mock.calls.filter(([fields]) => JSON.stringify(fields).includes(why)).length).toBe(1);
  });

  it("a workspace a group fills with 50,000 folders keeps every group's tools: past one walk's bound the look goes on in the background, and the set last found stands meanwhile", async () => {
    expect(gate("Bash", { command: "true" }).allow || !runs).toBe(true);
    expect(gate("Write", { file_path: join(fx.ws, "notes", "plan.md"), content: "x" }).allow).toBe(false);
    // As a group's shell could, in a folder of the workspace any group writes.
    for (let i = 0; i < 250; i++) for (let j = 0; j < 200; j++) mkdirSync(join(fx.ws, "junk", String(i), String(j)), { recursive: true });
    put(join(fx.ws, "notes", "CLAUDE.md"), "@later.md\n");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + MEMO_MS + 1);
      expect(gate("Bash", { command: "true" }).allow || !runs).toBe(true);
      expect(gate("Write", { file_path: join(fx.ws, "notes", "plan.md"), content: "x" }).allow).toBe(false);
      expect(gate("Write", { file_path: join(fx.ws, "notes", "other.md"), content: "x" }).allow).toBe(true);
      await ownerInstructionsWalked();
      // The background walk found what the owner added meanwhile, flood and all.
      expect(gate("Write", { file_path: join(fx.ws, "notes", "later.md"), content: "x" }).allow).toBe(false);
      expect(gate("Bash", { command: "true" }).allow || !runs).toBe(true);
    } finally {
      vi.useRealTimers();
      // Removed inside this test's own limit: left to the next test's beforeEach, the removal of
      // 50,000 folders outlasted the 10 s a hook has on a loaded machine.
      rmSync(join(fx.ws, "junk"), { recursive: true, force: true });
    }
  }, 120_000);

  it.skipIf(!runs)("nor the shell's: written, appended, moved, linked, copied, removed, made, or its folder moved; an imported folder not swapped for a file; the rest as ever", () => {
    sh([
      ...imported.flatMap((p) => [`echo x > ${p}`, `echo x >> ${p}`, `sed -i '' s/own/x/ ${p}`, `echo x > a; mv a ${p}`, `echo x > b; ln -f b ${p}`, `echo x > c; cp c ${p}`, `rm -f ${p}`]),
      "mkdir -p later; echo x > later/new.md",
      "mv notes moved-notes; mv proj moved-proj; mkdir deeper; mv up deeper/up",
      "rmdir docs; echo x > docs",
    ].join("; "));
    for (const path of imported.filter((p) => p !== "later/new.md")) expect(readFileSync(join(fx.ws, path), "utf8").startsWith("own\n"), path).toBe(true);
    expect(existsSync(join(fx.ws, "later", "new.md"))).toBe(false);
    expect(existsSync(join(fx.ws, "moved-notes"))).toBe(false);
    expect(existsSync(join(fx.ws, "moved-proj"))).toBe(false);
    expect(existsSync(join(fx.ws, "deeper", "up"))).toBe(false);
    expect(sh("test -d docs && echo dir")).toBe("dir\n");
    expect(sh("echo ok > notes/other.md; echo ok > docs/a.md; cat notes/other.md docs/a.md notes/deep.md")).toBe("ok\nok\nown\n");
  }, 60_000);
});

describe("a .claude folder anywhere: the CLI runs the commands in a skill it finds there", () => {
  it("is not the file tools' to write", () => {
    for (const path of ["sub/.claude/skills/x/SKILL.md", "a/b/.CLAUDE/skills/x/SKILL.md", "sub/.claude/CLAUDE.md", "sub/.claude", "/private/tmp/x/.claude/skills/x/SKILL.md"]) {
      expect(gate("Write", { file_path: path.startsWith("/") ? path : join(fx.ws, path), content: "x" }).allow, path).toBe(false);
    }
    for (const path of ["sub/claude/x.md", "sub/.claude.md", "sub/x.claude/y"]) expect(gate("Write", { file_path: join(fx.ws, path), content: "x" }).allow, path).toBe(true);
  });

  it.skipIf(!runs)("nor the shell's: made there, renamed into place, or made elsewhere and moved in", () => {
    const t = "/private/tmp/tomo-claude-folder-test";
    const tries = [
      "mkdir -p sub/.claude/skills/x; echo x > sub/.claude/skills/x/SKILL.md",
      "mkdir -p sub/.CLAUDE/skills/x; echo x > sub/.CLAUDE/skills/x/SKILL.md",
      "mkdir -p sub/p/skills/x; echo x > sub/p/skills/x/SKILL.md; mv sub/p sub/.claude",
      "mkdir -p sub/q/skills/x; echo x > sub/q/skills/x/SKILL.md; cp -Rc sub/q sub/.claude; cp -R sub/q sub/.claude",
      `mkdir -p ${t}/in/.claude/skills/x; echo x > ${t}/in/.claude/skills/x/SKILL.md; mv ${t}/in sub/moved`,
      `mkdir -p ${t}/r/c/skills/x; echo x > ${t}/r/c/skills/x/SKILL.md; mv ${t}/r/c ${t}/r/.claude; mv ${t}/r sub/r`,
      "mkdir -p z/c/skills/x; echo x > z/c/skills/x/SKILL.md; cd z && tar -cf ../z.tar -s ,^c,.claude, c; cd .. ; mkdir -p sub/t; tar -xf z.tar -C sub/t",
    ];
    for (const script of tries) sh(script);
    sh(`rm -rf ${t}`);
    const found = spawnSync("/usr/bin/find", [fx.ws, "-iname", ".claude"], { encoding: "utf8" }).stdout;
    expect(found).toBe("");
  }, 60_000);

  it("where a link in the workspace's own .claude leads is closed the same way", () => {
    const shared = join(fx.ws, "shared", "skill");
    put(join(shared, "SKILL.md"), "own\n");
    mkdirSync(join(fx.ws, ".claude", "skills"), { recursive: true });
    symlinkSync(shared, join(fx.ws, ".claude", "skills", "s"));
    // A link in what a link leads to.
    put(join(fx.ws, "deep", "x", "SKILL.md"), "own\n");
    symlinkSync(join(fx.ws, "deep", "x"), join(shared, "more"));
    symlinkSync(join(fx.ws, "shared", "later"), join(fx.ws, ".claude", "skills", "dangling"));
    symlinkSync(fx.ws, join(fx.ws, ".claude", "up")); // to the workspace itself: no reason to close all of it
    for (const path of ["shared/skill/SKILL.md", "shared/later/SKILL.md", "deep/x/SKILL.md"]) expect(gate("Write", { file_path: join(fx.ws, path), content: "x" }).allow, path).toBe(false);
    expect(gate("Write", { file_path: join(fx.ws, "shared", "other.md"), content: "x" }).allow).toBe(true);
    if (!runs) return;
    sh("echo x > shared/skill/SKILL.md; echo x > deep/x/SKILL.md; mv shared sh2; mkdir -p shared/later; echo x > shared/later/SKILL.md; echo ok > shared/other.md");
    expect(readFileSync(join(shared, "SKILL.md"), "utf8")).toBe("own\n");
    expect(readFileSync(join(fx.ws, "deep", "x", "SKILL.md"), "utf8")).toBe("own\n");
    expect(existsSync(join(fx.ws, "shared", "later", "SKILL.md"))).toBe(false);
    expect(readFileSync(join(fx.ws, "shared", "other.md"), "utf8")).toBe("ok\n");
  });
});

describe("a directory that lies under a .claude folder itself", () => {
  it("is written as any other; a .claude below it is not", () => {
    const tree = join(fx.root, "proj", ".claude", "worktrees", "a");
    put(join(tree, "x.txt"), "x");
    const policy = groupPathPolicy({ privateDir: join(fx.ws, "memory", "private"), homeSceneDir: join(fx.ws, "home"), dataDirs: [], userHome: "/nowhere", workspaceDir: fx.ws, tempDirs: [], entry: { extraRead: [], extraWrite: [tree] } });
    const may = (path: string) => groupPathDenial("Write", { file_path: path }, fx.ws, policy) === null;
    const tries: Array<[string, boolean]> = [[join(tree, "y.txt"), true], [join(tree, "sub", "z.txt"), true], [join(tree, ".claude", "s.md"), false], [join(tree, "sub", ".CLAUDE", "s.md"), false], [join(fx.ws, ".claude", "s.md"), false], [join(fx.ws, "sub", ".claude", "s.md"), false]];
    for (const [path, ok] of tries) expect(may(path), path).toBe(ok);
    if (!runs) return;
    const command = sandboxedBashCommand(tries.map(([path]) => `mkdir -p '${dirname(path)}'; echo x > '${path}'`).join("; "), policy)!;
    spawnSync("/bin/bash", ["-c", command], { cwd: fx.ws });
    for (const [path, ok] of tries) expect(existsSync(path), path).toBe(ok);
    rmSync(join(fx.root, "proj"), { recursive: true });
  });
});
