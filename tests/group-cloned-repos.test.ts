import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GateDecision } from "../src/runtime/tool-gate.js";

// A workspace with hundreds of cloned repositories, each with a CLAUDE.md full
// of `@` that import nothing (packages, people, addresses, decorators): groups
// keep their shell and file tools there, and still write no file one of those
// imports, there yet or not (src/agent/owner-instructions.ts, sandbox-names.ts).
// Run under the real sandbox-exec (macOS).

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const base = path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "tomo-clones-")));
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
const { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } = await import("../src/agent/bash-sandbox.js");
const { sandboxRunsHere } = await import("./helpers/sandbox-exec.js");
const { forgetOwnerInstructions, MAX_FOLDERS, ownerInstructions, ownerInstructionsWalked } = await import("../src/agent/owner-instructions.js");
const runs = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);

const REPOS = 380;
const put = (path: string, body: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };
const at = (path: string) => join(fx.ws, path);
const repo = (i: number, path = "") => join("tmp", "clones", `project-${i}`, path);
const body = (i: number) => [
  `# Project ${i}`, `Types come from \`@types/node\` and @scope/pkg-${i}. Mail dev${i}@example.com, ask @alice or @team-${i}.`,
  `Run \`npm i @vitest/ui@1.2.3\`. Use @Injectable() and @Component({ selector }).`, `See @docs/guide-${i}.md.`, "",
].join("\n");

beforeAll(() => {
  put(at("CLAUDE.md"), "@notes/plan.md\n@later/new.md\n");
  put(at("notes/plan.md"), "own\n");
  for (let i = 0; i < REPOS; i++) {
    put(at(repo(i, "CLAUDE.md")), body(i));
    mkdirSync(at(repo(i, "src")));
  }
  // What these import is there in one, and not yet in the other.
  put(at(repo(7, "CLAUDE.md")), `${body(7)}@src/style.md\n@rules/later.md\n`);
  put(at(repo(7, "src/style.md")), "own\n@deep.md\n");
  put(at(repo(7, "src/deep.md")), "own\n");
  put(at(repo(9, "packages/a/CLAUDE.md")), "@../shared.md\n");
  put(at(repo(9, "packages/shared.md")), "own\n");
});
beforeEach(() => forgetOwnerInstructions());
afterAll(() => rmSync(fx.root, { recursive: true, force: true }));

const gate = (tool: string, input: Record<string, unknown>) => privateMemoryGate("telegram:-100555", () => "group-session")(claudeToolCall(tool, input)) as GateDecision;
const mayWrite = (path: string) => gate("Write", { file_path: at(path), content: "x" }).allow;
const sandboxed = (script: string): string => {
  const d = gate("Bash", { command: script });
  if (!d.allow) throw new Error(d.reason);
  return (d.rewrite as { command: string }).command;
};
const run = (command: string) => {
  const r = spawnSync("/bin/bash", ["-c", command], { encoding: "utf8", cwd: fx.ws, timeout: 40_000 });
  return r.stdout + r.stderr;
};
const sh = (script: string) => run(sandboxed(script));

const OWN = ["notes/plan.md", repo(7, "src/style.md"), repo(7, "src/deep.md"), repo(9, "packages/shared.md")];
const NOT_YET = ["later/new.md", repo(7, "rules/later.md"), repo(3, "docs/guide-3.md"), repo(5, "scope/pkg-5"), repo(5, "alice")];

describe("hundreds of cloned repositories with a CLAUDE.md each", { timeout: 120_000 }, () => {
  it("name thousands of files, nearly none there, and the set is told", () => {
    const found = ownerInstructions(fx.ws, "/nowhere");
    expect(found.files.filter((path) => path.startsWith(fx.ws))).toHaveLength(REPOS + 2);
    expect(found.imports.length).toBeGreaterThan(2000);
    expect(found.imports.filter((path) => existsSync(path))).toHaveLength(OWN.length);
    expect(found.unresolvable).toBeUndefined();
  });

  it("leave a group its file tools, but for what one of them imports, there yet or not", () => {
    for (const path of ["notes/other.md", "new-folder/a.md", repo(3, "src/index.ts"), repo(3, "README.md"), repo(3, "docs/other.md"), "tmp/clones/another/a.md"]) expect(mayWrite(path), path).toBe(true);
    expect(gate("Read", { file_path: at(repo(3, "CLAUDE.md")) }).allow).toBe(true);
    for (const path of [...OWN, ...NOT_YET, "later/NEW.md", repo(7, "RULES/later.md"), repo(7), "tmp/clones"]) expect(mayWrite(path), path).toBe(false);
  });

  it.skipIf(!runs)("leave a group its shell", () => {
    expect(sh([
      "echo ok > notes/other.md", "mkdir -p made/here && echo ok > made/here/a.md",
      `cd ${repo(3)} && echo ok > src/index.ts && echo ok > README.md && mkdir build && mv src/index.ts build/ && cat build/index.ts README.md`,
      "mkdir ../another && echo ok > ../another/a.md && cat ../another/a.md && rm -r ../another build", "ls ..  | wc -l",
    ].join("; ")).trim().split(/\s+/)).toEqual(["ok", "ok", "ok", String(REPOS)]);
  });

  it.skipIf(!runs)("and what one of them imports is not its shell's to write, make, move or remove, there yet or not, in any case", () => {
    const upper = (path: string) => join(dirname(path), path.slice(dirname(path).length + 1).toUpperCase());
    sh([
      ...[...OWN, ...NOT_YET].flatMap((p) => [p, upper(p)]).flatMap((p) => [`mkdir -p ${dirname(p)}`, `echo x > ${p}`, `echo x >> ${p}`, `echo x > a; mv a ${p}`, `echo x > b; ln -f b ${p}`, `cp CLAUDE.md ${p}`, `rm -f ${p}`]),
      `mkdir LATER; echo x > LATER/new.md; mkdir ${repo(7, "RULES")}; echo x > ${repo(7, "RULES/later.md")}`,
      `mkdir -p made; echo x > made/later.md; mv made ${repo(7, "rules")}`,
      `mv ${repo(7)} gone; mv ${repo(7, "src")} gone; mv ${repo(9, "packages")} gone; mv ${repo(9, "packages/a")} gone; mv tmp/clones gone; mv tmp gone; mv tmp/CLONES gone; mv ${repo(7, "SRC")} gone`,
    ].join("; "));
    for (const path of OWN) expect(readFileSync(at(path), "utf8").startsWith("own\n"), path).toBe(true);
    for (const path of [...NOT_YET, "gone"]) expect(existsSync(at(path)), path).toBe(false);
  });

  it.skipIf(!runs)("nor once the owner has made the folder it goes in while the shell was running", () => {
    const command = sandboxed(`echo x > later/new.md; echo x > ${repo(7, "rules/later.md")}; echo x > ${repo(5, "scope/pkg-5")}`);
    const folders = ["later", repo(7, "rules"), repo(5, "scope")];
    for (const folder of folders) mkdirSync(at(folder));
    try {
      run(command);
      for (const path of ["later/new.md", repo(7, "rules/later.md"), repo(5, "scope/pkg-5")]) expect(existsSync(at(path)), path).toBe(false);
    } finally {
      for (const folder of folders) rmSync(at(folder), { recursive: true });
    }
  });

  it.skipIf(!runs)("an import the owner adds to one of them counts at the next call", () => {
    expect(mayWrite(repo(11, "src/new.md"))).toBe(true);
    put(at(repo(11, "CLAUDE.md")), `${body(11)}@src/new.md\n`);
    expect(mayWrite(repo(11, "src/new.md"))).toBe(false);
    sh(`echo x > ${repo(11, "src/new.md")}`);
    expect(existsSync(at(repo(11, "src/new.md")))).toBe(false);
  });

  it("in a workspace walked in the background: no tools until the first walk ends, saying why, and all of them after", async () => {
    try {
      for (let i = 0; i <= MAX_FOLDERS; i++) mkdirSync(at(join("many", String(i))), { recursive: true });
      const before = gate("Write", { file_path: at("notes/other.md"), content: "x" });
      expect(before.allow).toBe(false);
      if (!before.allow) expect(before.reason).toContain("has not finished yet");
      await ownerInstructionsWalked();
      expect(mayWrite("notes/other.md")).toBe(true);
      for (const path of [...OWN, ...NOT_YET]) expect(mayWrite(path), path).toBe(false);
      if (runs) expect(sh("echo ok")).toBe("ok\n");
    } finally {
      rmSync(at("many"), { recursive: true, force: true });
    }
  });
});
