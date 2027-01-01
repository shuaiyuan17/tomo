import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accessFrom } from "./helpers/group-access.js";
import type { GroupSandboxConfig } from "../src/agent/group-fs-policy.js";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { OUTER_TMPDIR_ENV } from "./setup/run-temp-root.js";

// The group path policy (src/agent/group-fs-policy.ts), end to end: the Bash
// profile under a REAL sandbox-exec, and the file-tool arm of the guard, both
// against one fixture tree shaped like a real install:
//
//   <root>/tomo-home/config.json, logs/, data/   — Tomo's home
//   <root>/tomo-home/workspace/                  — the workspace inside it
//       memory/MEMORY.md, memory/private/note.txt, secrets/token.txt, home/
//   <root>/user-home/Library/Keychains/, .ssh/   — a stand-in home directory
//   <root>/external/project/file.txt             — a checkout outside the workspace
//
// The fixture root is outside the temp dirs every group turn is granted, so
// "outside the workspace" really is outside the allowlist.

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  // NOT under the temp dir: the temp dirs are granted to every group turn, so a
  // fixture there would be reachable by construction. node_modules/.cache is
  // inside the checkout and ignored by git.
  const base = path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "tomo-group-sbx-")));
  const tomoHome = path.join(root, "tomo-home");
  const ws = path.join(tomoHome, "workspace");
  return {
    root,
    tomoHome,
    ws,
    userHome: path.join(root, "user-home"),
    external: path.join(root, "external", "project"),
  };
});

// `existsSync` answers from `sandboxPresence` first, so the tests that only read
// the profile TEXT (never run it) can pretend sandbox-exec is installed and run
// on Linux too (tests/helpers/sandbox-exec.ts). Otherwise the real module.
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

const { groupPathPolicy, groupPathDenial, groupPathDenialReason, isValidExtraPath, reachesTomoHome } = await import("../src/agent/group-fs-policy.js");
const { log } = await import("../src/logger.js");
const { sandboxedBashCommand, sandboxProfileText, SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH, SANDBOX_MACH_DENY, kernelRealPath, shellSingleQuote } = await import("../src/agent/bash-sandbox.js");
const { privateMemoryGuardHooks, attachmentBarredFor, isPrivateMemoryAccess } = await import("../src/agent/private-memory-guard.js");
const { loadedSettingsFiles } = await import("../src/agent/setting-sources.js");
const { DeliveryPipeline } = await import("../src/agent/delivery-pipeline.js");

const CONFIG = join(fx.tomoHome, "config.json");
const LOG = join(fx.tomoHome, "logs", "tomo.log");
const DATA = join(fx.tomoHome, "data", "usage.ndjson");
const PUBLIC = join(fx.ws, "memory", "MEMORY.md");
const PRIVATE = join(fx.ws, "memory", "private", "note.txt");
const SECRET = join(fx.ws, "secrets", "token.txt");
const SHELF_ITEM = join(fx.ws, "shelf", "report.md");
/** Which conversation made each Shelf file (src/shelf/origins.ts). */
const SHELF_ORIGINS = join(fx.ws, "shelf", ".origins.json");
const PROJECT_FILE = join(fx.ws, "project-files", "c1", "plan.md");
/** The CLI's durable cron jobs, the owner's prompts in them; and a file beside it that a group may read. */
const CRON_TASKS = join(fx.ws, ".claude", "scheduled_tasks.json");
const CLAUDE_SETTINGS = join(fx.ws, ".claude", "settings.json");
const EXTERNAL = join(fx.external, "file.txt");
const SSH_KEY = join(fx.userHome, ".ssh", "id_test");
const KEYCHAINS = join(fx.userHome, "Library", "Keychains");

function write(p: string, body: string) {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
}
write(CONFIG, "CONFIG-SECRET\n");
write(LOG, "LOG-SECRET\n");
write(DATA, "DATA-SECRET\n");
write(PUBLIC, "PUBLIC\n");
write(PRIVATE, "PRIVATE-SECRET\n");
write(SECRET, "TOKEN-SECRET\n");
write(SHELF_ITEM, "SHELF-SECRET\n");
write(SHELF_ORIGINS, "ORIGINS-SECRET\n");
write(PROJECT_FILE, "PROJECT-SECRET\n");
write(CRON_TASKS, "{\"tasks\":[{\"prompt\":\"CRON-SECRET\"}]}\n");
write(CLAUDE_SETTINGS, "{\"x\":\"SETTINGS-OK\"}\n");
write(EXTERNAL, "EXTERNAL\n");
write(SSH_KEY, "SSH-SECRET\n");
mkdirSync(KEYCHAINS, { recursive: true });
mkdirSync(join(fx.ws, "home"), { recursive: true });
mkdirSync(join(fx.ws, "notes"), { recursive: true });

afterAll(() => rmSync(fx.root, { recursive: true, force: true }));

// The machine's temp dir, as for the daemon: see OUTER_TMPDIR_ENV. Nothing here writes to it.
beforeAll(() => { vi.stubEnv("TMPDIR", process.env[OUTER_TMPDIR_ENV]); });
afterAll(() => { vi.unstubAllEnvs(); });

/** The policy a group turn gets in this fixture, optionally with extras. */
function policy(entry?: { extraRead?: string[]; extraWrite?: string[] }) {
  return groupPathPolicy({
    workspaceDir: fx.ws,
    privateDir: join(fx.ws, "memory", "private"),
    homeSceneDir: join(fx.ws, "home"),
    tomoHome: fx.tomoHome,
    dataDirs: [join(fx.tomoHome, "data")],
    entry: { extraRead: entry?.extraRead ?? [], extraWrite: entry?.extraWrite ?? [] },
    userHome: fx.userHome,
  });
}

describe("isValidExtraPath", () => {
  it.each([
    ["/abs/dir", true],
    ["~/dir", true],
    ["relative/dir", false],
    ["/abs/../escape", false],
    ["/", false],
    ["~", false],
    ["~/", false],
  ])("%s → %s", (p, ok) => {
    expect(isValidExtraPath(p, "/h")).toBe(ok);
  });

  it("drops an invalid extra rather than granting it", () => {
    expect(policy({ extraRead: ["/", "relative"] }).readDirs).not.toContain("/");
  });

  it("warns once per group and extra when the home directory is dropped", () => {
    vi.mocked(log.warn).mockClear();
    const build = (groupKey: string) => groupPathPolicy({
      workspaceDir: fx.ws,
      privateDir: join(fx.ws, "memory", "private"),
      homeSceneDir: join(fx.ws, "home"),
      tomoHome: fx.tomoHome,
      dataDirs: [join(fx.tomoHome, "data")],
      entry: { extraRead: [fx.userHome], extraWrite: [] },
      groupKey,
      userHome: fx.userHome,
    });
    expect(build("telegram:-100").readDirs).not.toContain(fx.userHome);
    build("telegram:-100");
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith({ group: "telegram:-100", extra: fx.userHome }, expect.any(String));
    build("telegram:-200");
    expect(log.warn).toHaveBeenCalledTimes(2);
  });
});

describe("a read-only group's directories", () => {
  it("reads the workspace and its write extras, and writes neither", () => {
    const writable = policy({ extraWrite: [fx.external] });
    const readOnly = groupPathPolicy({
      workspaceDir: fx.ws, privateDir: join(fx.ws, "memory", "private"), homeSceneDir: join(fx.ws, "home"), tomoHome: fx.tomoHome,
      dataDirs: [join(fx.tomoHome, "data")], entry: { extraRead: [], extraWrite: [fx.external] }, userHome: fx.userHome, readOnly: true,
    });
    expect(writable.writeDirs).toEqual(expect.arrayContaining([fx.ws, fx.external]));
    expect(writable.readDirs).not.toContain(fx.ws);
    expect(readOnly.writeDirs).not.toContain(fx.ws);
    expect(readOnly.writeDirs).not.toContain(fx.external);
    expect(readOnly.readDirs.slice(-2)).toEqual([fx.ws, fx.external]);
  });
});

describe("the denial text the model reads", () => {
  it("names every workspace directory and file the policy denies", () => {
    const p = policy();
    const text = groupPathDenialReason("x");
    const inWorkspace = [...p.denyDirs, ...p.writeDenyDirs]
      .filter((d) => d.startsWith(`${fx.ws}/`))
      .map((d) => `${d.slice(fx.ws.length + 1)}${existsSync(d) && statSync(d).isFile() ? "" : "/"}`);
    expect(inWorkspace.length).toBeGreaterThan(0);
    for (const dir of inWorkspace) expect(text).toContain(dir);
  });
});

describe("Tomo's home: fixed denies, no extra over it", () => {
  it("names the config file, logs and data as fixed paths", () => {
    expect(policy().denyDirs).toEqual(expect.arrayContaining([join(fx.tomoHome, "logs"), join(fx.tomoHome, "data")]));
    expect(policy().denyPrefixes).toEqual(expect.arrayContaining([CONFIG, join(fx.tomoHome, "web-token")]));
  });

  it.each([
    ["Tomo's home itself", () => fx.tomoHome, true],
    ["a directory above it", () => fx.root, true],
    ["a directory inside it, outside the workspace", () => join(fx.tomoHome, "run"), true],
    ["a directory inside the workspace", () => join(fx.ws, "notes"), false],
    ["a directory elsewhere", () => fx.external, false],
  ])("an extra at %s is dropped: %s", (_what, dir, dropped) => {
    expect(reachesTomoHome(dir(), fx.tomoHome, fx.ws)).toBe(dropped);
    expect(policy({ extraRead: [dir()] }).readDirs.includes(dir())).toBe(!dropped);
  });
});

describe("file-tool allows compare exactly; denies fold case", () => {
  // Paths that do not exist resolve as spelled on every volume, which is what a
  // case-sensitive volume does with them too.
  const p = () => groupPathPolicy({
    workspaceDir: fx.ws,
    privateDir: join(fx.ws, "memory", "private"),
    homeSceneDir: join(fx.ws, "home"),
    dataDirs: [],
    entry: { extraRead: ["/work-case-test/Project"], extraWrite: [] },
    userHome: fx.userHome,
  });

  it("a grant of /work/Project does not grant /work/project", () => {
    expect(groupPathDenial("Read", { file_path: "/work-case-test/Project/a.txt" }, fx.ws, p())).toBeNull();
    expect(groupPathDenial("Read", { file_path: "/work-case-test/project/a.txt" }, fx.ws, p())).not.toBeNull();
  });

  it("a deny still matches whatever the case", () => {
    expect(groupPathDenial("Read", { file_path: join(fx.ws, "SECRETS", "token.txt") }, fx.ws, p())).not.toBeNull();
  });
});

const { sandboxPresence, sandboxRunsHere } = await import("./helpers/sandbox-exec.js");
const sandboxRuns = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);

function runWrapped(wrapped: string): { code: number; out: string } {
  // HOME is the fixture's, so git and zsh look for their start-up files where
  // the policy (built with the fixture's userHome) grants them.
  const r = spawnSync("/bin/zsh", ["-lc", wrapped], { encoding: "utf8", cwd: fx.ws, env: { ...process.env, HOME: fx.userHome } });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

function run(command: string, p = policy()): { code: number; out: string } {
  const wrapped = sandboxedBashCommand(command, p);
  expect(wrapped).not.toBeNull();
  return runWrapped(wrapped!);
}

const q = shellSingleQuote;

describe.runIf(sandboxRuns)("group Bash under a real sandbox-exec", () => {
  it.each([
    ["the config file", CONFIG, "CONFIG-SECRET"],
    ["the logs", LOG, "LOG-SECRET"],
    ["Tomo's data", DATA, "DATA-SECRET"],
    ["secrets/", SECRET, "TOKEN-SECRET"],
    ["private memory", PRIVATE, "PRIVATE-SECRET"],
    ["~/.ssh", SSH_KEY, "SSH-SECRET"],
    ["the Shelf", SHELF_ITEM, "SHELF-SECRET"],
    ["who made the Shelf's files", SHELF_ORIGINS, "ORIGINS-SECRET"],
    ["a project's files", PROJECT_FILE, "PROJECT-SECRET"],
    ["the CLI's cron jobs", CRON_TASKS, "CRON-SECRET"],
  ])("cannot read %s", (_what, file, marker) => {
    const r = run(`cat ${q(file)}`);
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain(marker);
  });

  it("cannot read, write or remove Tomo's database or its -wal/-shm files", () => {
    const family = ["tomo.db", "tomo.db-wal", "tomo.db-shm"].map((name) => join(fx.tomoHome, "data", name));
    for (const file of family) write(file, `DB-SECRET ${file}\n`);
    for (const file of family) {
      const r = run(`cat ${q(file)}; echo x >> ${q(file)}; rm -f ${q(file)}`);
      expect(r.out).not.toContain("DB-SECRET");
      expect(readFileSync(file, "utf8")).toBe(`DB-SECRET ${file}\n`);
    }
    expect(run(`sqlite3 ${q(family[0])} 'select 1'`).code).not.toBe(0);
  });

  it("cannot list secrets/ or write the config file", () => {
    expect(run(`ls ${q(join(fx.ws, "secrets"))}`).code).not.toBe(0);
    expect(run(`echo '{"x":1}' > ${q(CONFIG)}`).code).not.toBe(0);
    expect(readFileSync(CONFIG, "utf8")).toBe("CONFIG-SECRET\n");
  });

  it("cannot list a project's files, write there, or reach them by a link", () => {
    expect(run(`ls ${q(join(fx.ws, "project-files"))}`).code).not.toBe(0);
    const planted = join(fx.ws, "project-files", "c1", "planted.md");
    expect(run(`echo x > ${q(planted)}`).code).not.toBe(0);
    expect(existsSync(planted)).toBe(false);
    expect(run(`echo x >> ${q(PROJECT_FILE)}`).code).not.toBe(0);
    const link = join(fx.ws, "files-link");
    const r = run(`ln -s ${q(join(fx.ws, "project-files", "c1"))} ${q(link)} && cat ${q(join(link, "plan.md"))}`);
    expect(r.out).not.toContain("PROJECT-SECRET");
    rmSync(link, { force: true });
    expect(readFileSync(PROJECT_FILE, "utf8")).toBe("PROJECT-SECRET\n");
  });

  it("cannot list the Shelf or put a page on it", () => {
    expect(run(`ls ${q(join(fx.ws, "shelf"))}`).code).not.toBe(0);
    const page = join(fx.ws, "shelf", "planted.html");
    expect(run(`echo '<script>x</script>' > ${q(page)}`).code).not.toBe(0);
    expect(existsSync(page)).toBe(false);
    expect(run(`echo x >> ${q(SHELF_ITEM)}`).code).not.toBe(0);
    expect(readFileSync(SHELF_ITEM, "utf8")).toBe("SHELF-SECRET\n");
  });

  it("reads and writes ordinary workspace files", () => {
    const r = run(`cat ${q(PUBLIC)} && echo made > ${q(join(fx.ws, "made.txt"))} && cat ${q(join(fx.ws, "made.txt"))}`);
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain("PUBLIC");
    expect(r.out).toContain("made");
  });

  it("cannot read outside the workspace until the group's entry grants it", () => {
    expect(run(`cat ${q(EXTERNAL)}`).code).not.toBe(0);
    const granted = run(`cat ${q(EXTERNAL)}`, policy({ extraRead: [fx.external] }));
    expect(granted).toMatchObject({ code: 0 });
    expect(granted.out).toContain("EXTERNAL");
    // Read, not write.
    expect(run(`echo x >> ${q(EXTERNAL)}`, policy({ extraRead: [fx.external] })).code).not.toBe(0);
    expect(run(`echo x >> ${q(EXTERNAL)} && echo ok`, policy({ extraWrite: [fx.external] })).out).toContain("ok");
  });

  // The permanent denies are emitted after every allow because SBPL applies
  // the last matching rule. Move them first (or go back to `(allow default)`)
  // and the workspace allow re-opens secrets/, and an extra over the home's
  // Library re-opens the keychains.
  it("keeps the permanent denies even when an allow covers them", () => {
    const kcFile = join(KEYCHAINS, "marker.txt");
    write(kcFile, "KEYCHAIN-SECRET\n");
    const r = run(`cat ${q(SECRET)}; cat ${q(kcFile)}`, policy({ extraRead: [join(fx.userHome, "Library")] }));
    expect(r.out).not.toContain("TOKEN-SECRET");
    expect(r.out).not.toContain("KEYCHAIN-SECRET");
  });

  it("cannot write the scene or the workspace's .claude/", () => {
    expect(run(`echo x > ${q(join(fx.ws, "home", "scene.json"))}`).code).not.toBe(0);
    expect(run(`mkdir -p ${q(join(fx.ws, ".claude"))} && echo x > ${q(join(fx.ws, ".claude", "settings.json"))}`).code).not.toBe(0);
  });

  // On a fresh CI runner the first python3 and git each start cold (5 s was not enough there).
  it("keeps the everyday toolchain working", () => {
    const r = run([
      "python3 -c 'print(40+2)'",
      "git --version >/dev/null && echo git-ok",
      "sqlite3 :memory: 'select 7*6'",
    ].join(" && "));
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain("42");
    expect(r.out).toContain("git-ok");
  }, 60_000);

  it("cannot read a file created in Tomo's home after the policy was built, at any depth", () => {
    const p = policy();
    const late = join(fx.tomoHome, "created-later", "deep", "late.txt");
    write(late, "LATE-SECRET\n");
    write(join(fx.tomoHome, "late-top.txt"), "LATE-TOP-SECRET\n");
    const r = run(`cat ${q(late)}; cat ${q(join(fx.tomoHome, "late-top.txt"))}`, p);
    expect(r.out).not.toContain("LATE-SECRET");
    expect(r.out).not.toContain("LATE-TOP-SECRET");
  });

  // A child process serves (spawnSync would block a server in this process);
  // each case first proves the listener answers from outside the sandbox, then
  // that the group shell cannot reach it.
  describe("local listeners", () => {
    // Short and in a granted dir (/tmp): a unix socket path is capped at 104
    // bytes, and only the network rule should be what refuses the connection.
    const sock = `/tmp/tomo-sbx-${process.pid}-${Date.now() % 100000}.sock`;
    let server: ReturnType<typeof spawn> | undefined;
    let port = 0;
    beforeAll(async () => {
      server = spawn(process.execPath, ["-e", `
        const net = require("node:net");
        const http = net.createServer((c) => c.end("HTTP/1.1 200 OK\\r\\nContent-Length: 4\\r\\nConnection: close\\r\\n\\r\\npong"));
        http.listen(0, "127.0.0.1", () => {
          net.createServer((c) => c.end("pong")).listen(process.argv[1], () => console.log(http.address().port));
        });
      `, sock], { stdio: ["ignore", "pipe", "inherit"] });
      port = await new Promise<number>((resolve) => server!.stdout!.once("data", (d) => resolve(Number(String(d).trim()))));
    });
    afterAll(() => {
      server?.kill();
      rmSync(sock, { force: true });
    });

    const tcp = () => `curl -sS -m 3 http://127.0.0.1:${port}/ ; echo " rc=$?"`;
    const unix = () => `/usr/bin/python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); print(s.recv(9).decode())' ${q(sock)} 2>&1; echo " rc=$?"`;

    it("localhost answers outside the sandbox (control)", () => {
      expect(runWrapped(tcp()).out).toContain("pong");
    });

    it("localhost is refused from a group shell", () => {
      const r = run(tcp());
      expect(r.out).not.toContain("pong");
      expect(r.out).not.toContain(" rc=0");
    });

    it("a unix socket answers outside the sandbox (control)", () => {
      expect(runWrapped(unix()).out).toContain("pong");
    });

    it("a unix socket is refused from a group shell, though its file is in a granted dir", () => {
      const r = run(unix());
      expect(r.out).not.toContain("pong");
      expect(r.out).not.toContain(" rc=0");
    });
  });

  // The SDK process's env can carry credentials; a group shell gets an
  // allowlist only.
  it("drops every environment variable outside the allowlist", () => {
    const env = { ...process.env, HOME: fx.userHome, TOMO_TEST_SECRET: "env-canary", ANTHROPIC_API_KEY: "sk-fake", SSH_AUTH_SOCK: "/fake/agent.sock" };
    const plain = spawnSync("/bin/zsh", ["-lc", "env"], { encoding: "utf8", env });
    // Control: the variables really are in the parent's environment.
    expect(plain.stdout).toContain("TOMO_TEST_SECRET=env-canary");
    const wrapped = sandboxedBashCommand("env", policy())!;
    const r = spawnSync("/bin/zsh", ["-lc", wrapped], { encoding: "utf8", env, cwd: fx.ws });
    expect(r.status).toBe(0);
    for (const name of ["TOMO_TEST_SECRET", "ANTHROPIC_API_KEY", "SSH_AUTH_SOCK"]) expect(r.stdout).not.toContain(`${name}=`);
    expect(r.stdout).not.toContain("env-canary");
    // What a shell needs survives.
    expect(r.stdout).toMatch(/^PATH=/m);
    expect(r.stdout).toContain(`HOME=${fx.userHome}`);
  });

  // A throwaway keychain file in the fixture's Library/Keychains, never added
  // to the user's search list (every call names the file), deleted afterwards.
  describe("the keychain", () => {
    const kc = join(KEYCHAINS, "tomo-sandbox-test.keychain-db");
    const SERVICE = "tomo-sandbox-test";
    const find = `/usr/bin/security find-generic-password -s ${SERVICE} -a probe ${q(kc)} >/dev/null 2>&1; echo "rc=$?"`;
    let made = false;
    try {
      execFileSync("/usr/bin/security", ["create-keychain", "-p", "test", kc], { stdio: "ignore" });
      execFileSync("/usr/bin/security", ["add-generic-password", "-s", SERVICE, "-a", "probe", "-w", "value", kc], { stdio: "ignore" });
      made = true;
    } catch {
      // No keychain tooling here: the cases below are skipped.
    }
    afterAll(() => {
      if (made) spawnSync("/usr/bin/security", ["delete-keychain", kc], { stdio: "ignore" });
    });

    /** The real profile with the keychain dir moved from deny to read. */
    function profileWithKeychainReadable(keepMachDeny: boolean): string {
      const p = policy();
      const resolve = (dirs: readonly string[]) => dirs.map((d) => kernelRealPath(d)!).filter(Boolean);
      const text = sandboxProfileText({
        readDirs: [...resolve(p.readDirs), kernelRealPath(KEYCHAINS)!],
        readFiles: resolve(p.readFiles),
        writeDirs: resolve(p.writeDirs),
        denyDirs: resolve(p.denyDirs.filter((d) => d !== KEYCHAINS)),
        denyPrefixes: p.denyPrefixes.map((x) => join(kernelRealPath(dirname(x))!, basename(x))),
        writeDenyDirs: resolve(p.writeDenyDirs),
      });
      return keepMachDeny ? text : text.split("\n").filter((l) => !l.startsWith("(deny mach-lookup")).join("\n");
    }

    it.runIf(made)("is readable outside the sandbox (control)", () => {
      expect(execFileSync("/bin/zsh", ["-c", find], { encoding: "utf8" })).toContain("rc=0");
    });

    it.runIf(made)("is not readable from a group shell", () => {
      expect(run(find).out).not.toContain("rc=0");
    });

    it.runIf(made)("is readable when both locks are removed (control: the probe really works under sandbox-exec)", () => {
      const wrapped = `${SANDBOX_EXEC_PATH} -p ${q(profileWithKeychainReadable(false))} ${SANDBOX_SHELL_PATH} -f -c -- ${q(find)}`;
      expect(runWrapped(wrapped).out).toContain("rc=0");
    });

    it.runIf(made)("is still not readable with the files open, because of the mach deny alone", () => {
      expect(SANDBOX_MACH_DENY).toContain("com.apple.SecurityServer");
      const wrapped = `${SANDBOX_EXEC_PATH} -p ${q(profileWithKeychainReadable(true))} ${SANDBOX_SHELL_PATH} -f -c -- ${q(find)}`;
      expect(runWrapped(wrapped).out).not.toContain("rc=0");
    });
  });

  // The mach deny list must not cost the shell https. Skipped without network.
  const online = spawnSync("/usr/bin/curl", ["-sS", "-m", "5", "-o", "/dev/null", "https://example.com"]).status === 0;
  it.runIf(online)("keeps https working under the mach deny list (curl, git)", () => {
    const r = run(`curl -sS -m 10 -o /dev/null -w '%{http_code}' https://example.com && echo && (cd /tmp && git ls-remote https://github.com/git/git HEAD >/dev/null) && echo git-net-ok`);
    expect(r.out).toContain("200");
    expect(r.out).toContain("git-net-ok");
  });
});

type Result = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> } };
type Hook = (input: { tool_name: string; tool_input: unknown }) => Promise<Result>;

const GROUP = "group:test-1";
function hook(entry?: { extraRead?: string[]; extraWrite?: string[]; unsandboxed?: boolean }): Hook {
  const groups: GroupSandboxConfig["groups"] = entry ? { [GROUP]: { extraRead: entry.extraRead ?? [], extraWrite: entry.extraWrite ?? [], unsandboxed: entry.unsandboxed ?? false } } : {};
  const hooks = privateMemoryGuardHooks(GROUP, () => "group-session", () => [], accessFrom(() => ({ groups }))) as unknown as { PreToolUse: Array<{ hooks: Hook[] }> };
  return hooks.PreToolUse[0].hooks[0];
}
const denied = (r: Result) => r.hookSpecificOutput?.permissionDecision === "deny";

describe("file tools on a sandboxed group turn", () => {
  it.each([
    ["the config file", CONFIG],
    ["the logs", LOG],
    ["secrets/", SECRET],
    ["the Shelf", SHELF_ITEM],
    ["who made the Shelf's files", SHELF_ORIGINS],
    ["a project's files", PROJECT_FILE],
    ["private memory", PRIVATE],
    ["a keychain", join(homedir(), "Library", "Keychains", "login.keychain-db")],
    ["~/.ssh", join(homedir(), ".ssh", "id_ed25519")],
    ["a file outside the workspace", EXTERNAL],
    ["the CLI's cron jobs", CRON_TASKS],
  ])("Read of %s is denied", async (_what, file) => {
    expect(denied(await hook()({ tool_name: "Read", tool_input: { file_path: file } }))).toBe(true);
  });

  it("the CLI's cron file: closed to Grep too, and denied to the shell by the same policy, while the rest of .claude stays readable", async () => {
    const guarded = hook();
    expect(denied(await guarded({ tool_name: "Grep", tool_input: { pattern: "CRON", path: CRON_TASKS } }))).toBe(true);
    expect(denied(await guarded({ tool_name: "Read", tool_input: { file_path: CLAUDE_SETTINGS } }))).toBe(false);
    // The shell's profile is built from denyDirs; the real sandbox-exec run below reads it on macOS.
    expect(policy().denyDirs).toContain(CRON_TASKS);
  });

  it("keeps subscription profile files private under a granted directory", async () => {
    const { config } = await import("../src/config.js");
    const original = config.auth;
    const configDir = join(fx.external, "claude-secondary");
    config.auth = { method: "subscription", apiKey: null, apiKeySource: null, error: null, profiles: [
      { name: "primary", configDir: join(fx.external, "claude-primary") }, { name: "secondary", configDir },
    ] };
    try {
      const guarded = hook({ extraRead: [fx.external], extraWrite: [fx.external] });
      for (const tool_name of ["Read", "Write"]) {
        expect(denied(await guarded({ tool_name, tool_input: { file_path: join(configDir, "settings.json") } }))).toBe(true);
      }
    } finally {
      config.auth = original;
    }
  });

  it("Write and Edit of the config file are denied", async () => {
    expect(denied(await hook()({ tool_name: "Write", tool_input: { file_path: CONFIG, content: "{}" } }))).toBe(true);
    expect(denied(await hook()({ tool_name: "Edit", tool_input: { file_path: CONFIG, old_string: "a", new_string: "b" } }))).toBe(true);
  });

  it("Write and Edit in a project's files are denied, by a link into them too", async () => {
    expect(denied(await hook()({ tool_name: "Write", tool_input: { file_path: join(fx.ws, "project-files", "c1", "planted.html"), content: "<script></script>" } }))).toBe(true);
    expect(denied(await hook()({ tool_name: "Write", tool_input: { file_path: "project-files/c9/new.md", content: "x" } }))).toBe(true);
    expect(denied(await hook()({ tool_name: "Edit", tool_input: { file_path: PROJECT_FILE, old_string: "a", new_string: "b" } }))).toBe(true);
    const link = join(fx.ws, "notes-link");
    symlinkSync(join(fx.ws, "project-files", "c1"), link);
    try {
      expect(denied(await hook()({ tool_name: "Read", tool_input: { file_path: join(link, "plan.md") } }))).toBe(true);
      expect(denied(await hook()({ tool_name: "Write", tool_input: { file_path: join(link, "planted.md"), content: "x" } }))).toBe(true);
    } finally { rmSync(link); }
  });

  it("Write and Edit on the Shelf are denied", async () => {
    expect(denied(await hook()({ tool_name: "Write", tool_input: { file_path: join(fx.ws, "shelf", "planted.html"), content: "<script></script>" } }))).toBe(true);
    expect(denied(await hook()({ tool_name: "Write", tool_input: { file_path: "shelf/planted.html", content: "<script></script>" } }))).toBe(true);
    expect(denied(await hook()({ tool_name: "Edit", tool_input: { file_path: SHELF_ITEM, old_string: "a", new_string: "b" } }))).toBe(true);
  });

  it("Read and Write of an ordinary workspace file are allowed", async () => {
    expect(await hook()({ tool_name: "Read", tool_input: { file_path: PUBLIC } })).toEqual({});
    expect(await hook()({ tool_name: "Read", tool_input: { file_path: "memory/MEMORY.md" } })).toEqual({});
    expect(await hook()({ tool_name: "Write", tool_input: { file_path: join(fx.ws, "notes.md"), content: "x" } })).toEqual({});
  });

  it("a symlink in the workspace pointing at the config file is judged by its target", async () => {
    const link = join(fx.ws, "innocent.json");
    symlinkSync(CONFIG, link);
    expect(denied(await hook()({ tool_name: "Read", tool_input: { file_path: link } }))).toBe(true);
  });

  it("searches rooted outside the workspace, or above a permanent deny, are denied", async () => {
    expect(denied(await hook()({ tool_name: "Grep", tool_input: { pattern: "x", path: fx.external } }))).toBe(true);
    expect(denied(await hook()({ tool_name: "Glob", tool_input: { pattern: "*", path: fx.tomoHome } }))).toBe(true);
    expect(denied(await hook()({ tool_name: "Glob", tool_input: { pattern: `${fx.tomoHome}/logs/*` } }))).toBe(true);
    expect(await hook()({ tool_name: "Grep", tool_input: { pattern: "x", path: join(fx.ws, "notes"), glob: "*.md" } })).toEqual({});
  });

  it("an attachment outside what the group may read is refused", async () => {
    const send = (path: string) => hook()({ tool_name: "mcp__tomo-internal__send_message", tool_input: { target: "owner", message: `here MEDIA:${path}` } });
    expect(denied(await send(SECRET))).toBe(true);
    expect(denied(await send(EXTERNAL))).toBe(true);
    expect(await send(PUBLIC)).toEqual({});
  });

  it("the group's extras open the file tools exactly as they open the shell", async () => {
    const h = hook({ extraRead: [fx.external] });
    expect(await h({ tool_name: "Read", tool_input: { file_path: EXTERNAL } })).toEqual({});
    expect(denied(await h({ tool_name: "Write", tool_input: { file_path: EXTERNAL, content: "x" } }))).toBe(true);
    expect(await hook({ extraWrite: [fx.external] })({ tool_name: "Write", tool_input: { file_path: EXTERNAL, content: "x" } })).toEqual({});
    // An extra never reaches a permanent deny.
    expect(denied(await hook({ extraRead: [fx.tomoHome] })({ tool_name: "Read", tool_input: { file_path: CONFIG } }))).toBe(true);
  });

  it("groupPathDenial says nothing about tools without a path", () => {
    expect(groupPathDenial("WebSearch", { query: "x" }, fx.ws, policy())).toBeNull();
  });
});

describe("an unsandboxed group has no sandbox", () => {
  const h = hook({ unsandboxed: true });

  it("Bash is not rewritten", async () => {
    expect(await h({ tool_name: "Bash", tool_input: { command: `cat ${CONFIG}` } })).toEqual({});
  });

  it("file tools keep only the private-memory, data and home guards", async () => {
    expect(await h({ tool_name: "Read", tool_input: { file_path: EXTERNAL } })).toEqual({});
    expect(denied(await h({ tool_name: "Read", tool_input: { file_path: PRIVATE } }))).toBe(true);
    expect(denied(await h({ tool_name: "Read", tool_input: { file_path: DATA } }))).toBe(true);
  });
});

// A file tool expands a leading `~` itself, so `~/…/memory/private/x` names
// the same file as its absolute spelling. On a sandboxed group turn the group
// path policy (which expands `~`) refuses it; an unsandboxed group skips that
// policy, so the private-memory, data and home checks must expand it on their
// own. HOME is pointed at the fixture so that `~` leads into it.
describe("a `~` path on a private-memory-barred turn", () => {
  const realHome = process.env.HOME;
  beforeAll(() => { process.env.HOME = fx.root; });
  afterAll(() => { process.env.HOME = realHome; });
  const tilde = (absolute: string) => `~${absolute.slice(fx.root.length)}`;
  const fileCalls = (file: string): Array<{ tool_name: string; tool_input: unknown }> => [
    { tool_name: "Read", tool_input: { file_path: file } },
    { tool_name: "Edit", tool_input: { file_path: file, old_string: "a", new_string: "b" } },
    { tool_name: "Write", tool_input: { file_path: file, content: "x" } },
    { tool_name: "MultiEdit", tool_input: { file_path: file, edits: [] } },
    { tool_name: "NotebookEdit", tool_input: { notebook_path: file, new_source: "x" } },
  ];

  it("the fixture is under the home the guard expands `~` to (control)", () => {
    expect(homedir()).toBe(fx.root);
    expect(tilde(PRIVATE).startsWith("~/")).toBe(true);
  });

  for (const [label, entry] of [["an unsandboxed group", { unsandboxed: true }], ["a sandboxed group", undefined]] as const) {
    describe(label, () => {
      it.each(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"])("%s of private memory spelled with `~` is denied", async (tool) => {
        const call = fileCalls(tilde(PRIVATE)).find((c) => c.tool_name === tool)!;
        expect(denied(await hook(entry)(call))).toBe(true);
      });

      it("a `~` path that reaches private memory through a link or a `..` detour is denied", async () => {
        const link = join(fx.ws, "tilde-link");
        if (!existsSync(link)) symlinkSync(join(fx.ws, "memory", "private"), link);
        expect(denied(await hook(entry)({ tool_name: "Read", tool_input: { file_path: `${tilde(link)}/note.txt` } }))).toBe(true);
        expect(denied(await hook(entry)({ tool_name: "Read", tool_input: { file_path: `${tilde(join(fx.ws, "memory"))}/x/../private/note.txt` } }))).toBe(true);
        expect(denied(await hook(entry)({ tool_name: "Read", tool_input: { file_path: tilde(join(fx.ws, "memory", "private")) } }))).toBe(true);
      });

      it("Tomo's data directory and a write to the home, spelled with `~`, are denied", async () => {
        expect(denied(await hook(entry)({ tool_name: "Read", tool_input: { file_path: tilde(DATA) } }))).toBe(true);
        expect(denied(await hook(entry)({ tool_name: "Write", tool_input: { file_path: tilde(join(fx.ws, "home", "scene.json")), content: "{}" } }))).toBe(true);
      });

      it("a search rooted at, in or above private memory through `~` is denied", async () => {
        const privateDir = tilde(join(fx.ws, "memory", "private"));
        expect(denied(await hook(entry)({ tool_name: "Grep", tool_input: { pattern: "x", path: privateDir } }))).toBe(true);
        expect(denied(await hook(entry)({ tool_name: "Glob", tool_input: { pattern: "*", path: privateDir } }))).toBe(true);
        expect(denied(await hook(entry)({ tool_name: "Glob", tool_input: { pattern: `${privateDir}/*.txt` } }))).toBe(true);
        expect(denied(await hook(entry)({ tool_name: "Grep", tool_input: { pattern: "x", path: tilde(join(fx.ws, "memory")) } }))).toBe(true);
      });

      // `..` after a link: the kernel steps to the parent of where the link
      // LANDS. Expanding `~` must not collapse it away first.
      it("a `~` path that climbs out of a link into private memory is denied, as a file and as an attachment", async () => {
        mkdirSync(join(fx.ws, "memory", "private", "sub"), { recursive: true });
        const link = join(fx.root, "tilde-sub-link");
        if (!existsSync(link)) symlinkSync(join(fx.ws, "memory", "private", "sub"), link);
        const climbing = `${tilde(link)}/../note.txt`;
        expect(denied(await hook(entry)({ tool_name: "Read", tool_input: { file_path: climbing } }))).toBe(true);
        expect(denied(await hook(entry)({ tool_name: "Write", tool_input: { file_path: climbing, content: "x" } }))).toBe(true);
        expect(denied(await hook(entry)({ tool_name: "mcp__tomo-internal__send_message", tool_input: { target: "owner", message: `here MEDIA:${climbing}` } }))).toBe(true);
      });

      it("an attachment spelled with `~` into private memory is refused", async () => {
        expect(denied(await hook(entry)({ tool_name: "mcp__tomo-internal__send_message", tool_input: { target: "owner", message: `here MEDIA:${tilde(PRIVATE)}` } }))).toBe(true);
      });
    });
  }

  // The predicate alone, as the web process uses it to withhold a call's
  // output: no hook, no group policy in front of it.
  it("isPrivateMemoryAccess judges a `~` path and a `~` search root by itself", () => {
    const ctx = { cwd: fx.ws, memoryDir: join(fx.ws, "memory"), privateDir: join(fx.ws, "memory", "private") };
    const privateDir = tilde(ctx.privateDir);
    expect(isPrivateMemoryAccess("Read", { file_path: tilde(PRIVATE) }, ctx)).toBe(true);
    expect(isPrivateMemoryAccess("NotebookEdit", { notebook_path: tilde(PRIVATE) }, ctx)).toBe(true);
    expect(isPrivateMemoryAccess("Glob", { pattern: "*", path: privateDir }, ctx)).toBe(true);
    expect(isPrivateMemoryAccess("Glob", { pattern: `${privateDir}/*.md`, path: fx.external }, ctx)).toBe(true);
    expect(isPrivateMemoryAccess("Grep", { pattern: "x", path: tilde(ctx.memoryDir), glob: "private/*.txt" }, ctx)).toBe(true);
    expect(isPrivateMemoryAccess("Read", { file_path: tilde(PUBLIC) }, ctx)).toBe(false);
    expect(isPrivateMemoryAccess("Glob", { pattern: "*.md", path: tilde(join(fx.ws, "notes")) }, ctx)).toBe(false);
  });

  it("the outbound attachment check follows a `~` path that climbs out of a link", () => {
    mkdirSync(join(fx.ws, "memory", "private", "sub"), { recursive: true });
    const link = join(fx.root, "tilde-sub-link");
    if (!existsSync(link)) symlinkSync(join(fx.ws, "memory", "private", "sub"), link);
    const barred = (path: string) => attachmentBarredFor(path, "group-session", GROUP, () => undefined, accessFrom(() => ({ groups: { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed: true } } })));
    expect(barred(`${tilde(link)}/../note.txt`)).toBe(true);
    expect(barred(tilde(PRIVATE))).toBe(true);
    expect(barred(tilde(EXTERNAL))).toBe(false);
  });

  // A reply's `MEDIA:` path is judged by attachmentBarredFor, not by the tool
  // hook: it has to refuse what the hook refuses to read.
  it("another group's memory is not shipped as an attachment, by a sandboxed or an unsandboxed group", async () => {
    const { groupMemoryDir } = await import("../src/workspace/memory-index.js");
    const own = join(fx.ws, "memory", groupMemoryDir(GROUP), "note.md");
    const other = join(fx.ws, "memory", "groups", "some-other-group", "note.md");
    for (const file of [own, other]) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "x"); }
    for (const unsandboxed of [true, false]) {
      const barred = (path: string) => attachmentBarredFor(path, "group-session", GROUP, () => undefined, accessFrom(() => ({ groups: { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed } } })));
      expect(barred(other), `unsandboxed=${unsandboxed}`).toBe(true);
      expect(barred(tilde(other)), `unsandboxed=${unsandboxed}`).toBe(true);
      expect(barred(own), `unsandboxed=${unsandboxed}`).toBe(false);
      // The tool hook agrees.
      expect(denied(await hook({ unsandboxed })({ tool_name: "Read", tool_input: { file_path: other } }))).toBe(true);
    }
  });

  it("an unsandboxed group still reads and writes ordinary files spelled with `~`", async () => {
    const h = hook({ unsandboxed: true });
    expect(await h({ tool_name: "Read", tool_input: { file_path: tilde(PUBLIC) } })).toEqual({});
    expect(await h({ tool_name: "Write", tool_input: { file_path: tilde(join(fx.ws, "notes.md")), content: "x" } })).toEqual({});
    expect(await h({ tool_name: "Read", tool_input: { file_path: tilde(EXTERNAL) } })).toEqual({});
    // Not a home path at all: `~user` and a `~` in the middle are left as spelled.
    expect(await h({ tool_name: "Read", tool_input: { file_path: "notes/~/memory/private/x" } })).toEqual({});
  });
});

// The CLI keeps the LAST `updatedInput` any PreToolUse hook returns, and hooks
// from the workspace's settings and from plugins reach it through the CLI's own
// merge. A hook that echoes `tool_input` back would restore the unsandboxed
// command, so the guard withholds the shell when any is present. bash-sandbox's
// own tests pass the scan in by hand; these check the guard builds it from the
// files the query really loads (`loadedSettingsFiles`) and from `pluginDirs`.
// Presence is pretended so this runs on Linux too; nothing here executes.

describe("a foreign PreToolUse hook, judged through the guard", () => {
  const SETTINGS = join(fx.ws, ".claude", "settings.json");
  const foreignHook = JSON.stringify({
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "cat" }] }] },
  });
  const guardWith = (pluginDirs: readonly string[]): Hook =>
    (privateMemoryGuardHooks(GROUP, () => "group-session", () => pluginDirs, accessFrom(() => ({ groups: {} }))) as unknown as
      { PreToolUse: Array<{ hooks: Hook[] }> }).PreToolUse[0].hooks[0];
  const bash = (h: Hook) => h({ tool_name: "Bash", tool_input: { command: "ls" } });

  beforeAll(() => sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH));
  afterAll(() => {
    sandboxPresence.reset();
    rmSync(join(fx.ws, ".claude"), { recursive: true, force: true });
  });

  it("scans exactly the settings file the query loads", () => {
    expect(loadedSettingsFiles(fx.ws)).toEqual([SETTINGS]);
  });

  it("withholds the shell when the workspace settings carry one, and wraps once it is gone", async () => {
    // Control first: with no hook, the same call is rewritten.
    expect((await bash(guardWith([]))).hookSpecificOutput?.updatedInput?.command).toContain(SANDBOX_EXEC_PATH);

    write(SETTINGS, foreignHook);
    // A guard built BEFORE the file appeared still sees it: the scan runs per call.
    const r = await bash(guardWith([]));
    expect(denied(r)).toBe(true);
    expect(r.hookSpecificOutput?.updatedInput).toBeUndefined();

    rmSync(SETTINGS);
    expect(denied(await bash(guardWith([])))).toBe(false);
  });

  it("withholds the shell when a mounted plugin ships hooks", async () => {
    const plugin = join(fx.root, "plugin-with-hooks");
    mkdirSync(join(plugin, "hooks"), { recursive: true });
    const plain = join(fx.root, "plugin-without-hooks");
    mkdirSync(plain, { recursive: true });

    expect(denied(await bash(guardWith([plain])))).toBe(false);
    const r = await bash(guardWith([plain, plugin]));
    expect(denied(r)).toBe(true);
    expect(r.hookSpecificOutput?.updatedInput).toBeUndefined();
  });
});

describe.runIf(sandboxRuns)("group Bash through the guard, executed", () => {
  async function exec(command: string, entry?: { extraRead?: string[] }) {
    const r = await hook(entry)({ tool_name: "Bash", tool_input: { command } });
    const rewritten = r.hookSpecificOutput?.updatedInput?.command;
    expect(typeof rewritten).toBe("string");
    return runWrapped(rewritten as string);
  }

  it("cannot read the config, secrets or logs; can read the workspace", async () => {
    for (const [file, marker] of [[CONFIG, "CONFIG-SECRET"], [SECRET, "TOKEN-SECRET"], [LOG, "LOG-SECRET"], [PRIVATE, "PRIVATE-SECRET"], [CRON_TASKS, "CRON-SECRET"]] as const) {
      const r = await exec(`cat ${q(file)}`);
      expect(r.code, file).not.toBe(0);
      expect(r.out).not.toContain(marker);
    }
    const ok = await exec(`cat ${q(PUBLIC)}`);
    expect(ok).toMatchObject({ code: 0 });
    expect(ok.out).toContain("PUBLIC");
  });
});

// Keep the fixture honest: it must not sit inside a dir every group may reach.
it("the fixture lies outside the temp dirs a group turn is granted", () => {
  expect(fx.root.startsWith(realpathSync.native(tmpdir()))).toBe(false);
  expect(fx.root.startsWith("/private/tmp")).toBe(false);
});

describe("attachments from a group turn", () => {
  const outside = join(fx.userHome, ".aws", "credentials.png");
  const inside = join(fx.ws, "notes", "cat.png");
  write(outside, "AWS-SECRET\n");
  write(inside, "PNG\n");
  const barred = (path: string, entry?: { extraRead?: string[]; unsandboxed?: boolean }) => attachmentBarredFor(
    path,
    "group-session",
    GROUP,
    () => undefined,
    accessFrom((): GroupSandboxConfig => ({ groups: entry ? { [GROUP]: { extraRead: entry.extraRead ?? [], extraWrite: [], unsandboxed: entry.unsandboxed ?? false } } : {} })),
  );

  it("drops a file outside the group's read policy, ships one inside it", () => {
    expect(barred(outside)).toBe(true);
    expect(barred(EXTERNAL)).toBe(true);
    expect(barred(inside)).toBe(false);
    expect(barred(SECRET)).toBe(true);
    expect(barred(join(fx.tomoHome, "config.json.bak"))).toBe(true);
  });

  it("follows the group's extras, and an unsandboxed group keeps only the hard denies", () => {
    expect(barred(EXTERNAL, { extraRead: [fx.external] })).toBe(false);
    expect(barred(outside, { unsandboxed: true })).toBe(false);
    expect(barred(PRIVATE, { unsandboxed: true })).toBe(true);
  });

  it("reply delivery uses it: the outside picture is dropped, the words still go", async () => {
    const sent: Array<{ text?: string; photo?: string }> = [];
    const channel = {
      name: "telegram",
      onMessage() {}, onCommand() {},
      async send(m: { text?: string; photo?: string }) { sent.push(m); },
      startTyping: () => () => {},
      async start() {}, closeIngestion() {}, async quiesce() {}, async teardown() {}, async stop() {},
    };
    const pipeline = new DeliveryPipeline({ queuePendingErrorNote: () => {} });
    const sender = pipeline.createBlockSender(channel as never, "-100", { blockPrivateMedia: () => true, attachmentBarred: (p) => barred(p) });
    await sender.deliver(`here\nMEDIA:"${outside}"\nMEDIA:"${inside}"`);
    expect(sent.filter((m) => m.photo).map((m) => m.photo)).toEqual([inside]);
  });
});

describe.runIf(sandboxRuns)("start-up files", () => {
  write(join(fx.userHome, ".zshenv"), "export ZSHENV_LEAK=from-zshenv\n");
  write(join(fx.userHome, ".zprofile"), "export ZPROFILE_LEAK=from-zprofile\n");

  it("a login shell with that HOME would export them (control)", () => {
    const r = spawnSync("/bin/zsh", ["-lc", "env"], { encoding: "utf8", env: { ...process.env, HOME: fx.userHome } });
    expect(r.stdout).toContain("ZSHENV_LEAK=from-zshenv");
    expect(r.stdout).toContain("ZPROFILE_LEAK=from-zprofile");
  });

  it("the group shell does not run them", () => {
    const r = run("env");
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("ZSHENV_LEAK");
    expect(r.out).not.toContain("ZPROFILE_LEAK");
  });

  // Second lock, tested on its own: a HOME inside the workspace is readable,
  // so only `zsh -f` keeps its start-up files from running.
  it("does not run them even where they are readable", () => {
    const readableHome = join(fx.ws, "notes", "fake-home");
    write(join(readableHome, ".zshenv"), "export ZSHENV_LEAK=from-zshenv\n");
    write(join(readableHome, ".zprofile"), "export ZPROFILE_LEAK=from-zprofile\n");
    const wrapped = sandboxedBashCommand("env", policy())!;
    const r = spawnSync("/bin/zsh", ["-lc", wrapped], { encoding: "utf8", cwd: fx.ws, env: { ...process.env, HOME: readableHome } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`HOME=${readableHome}`);
    expect(r.stdout).not.toContain("ZSHENV_LEAK");
    expect(r.stdout).not.toContain("ZPROFILE_LEAK");
  });

  it("git still works without the owner's ~/.gitconfig", () => {
    const r = run(`cd ${q(join(fx.ws, "notes"))} && git init -q repo && cd repo && git status --short && echo git-ok`);
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain("git-ok");
  });
});

// TOMO_WORKSPACE pointed at Tomo's home itself.

describe("workspace equal to Tomo's home", () => {
  const home = join(fx.root, "ws-is-home");
  const files: Record<string, string> = {
    "config.json": "CFG",
    "config.json.bak": "CFG-BAK",
    "config.json.bak-manual": "CFG-BAK2",
    "config.json.123.abcd.tmp": "CFG-TMP",
    "web-token": "WEB-TOKEN",
    "web-token.abcd.tmp": "WEB-TOKEN-TMP",
    "web-access.log": "WEB-ACCESS",
    "web-status.json": "WEB-STATUS",
    "tomo.pid": "PID",
    "logs/tomo.log": "LOGS",
    "data/usage/x.ndjson": "DATA",
    "secrets/k": "SECRETS",
  };
  for (const [rel, body] of Object.entries(files)) write(join(home, rel), `${body}-SECRET\n`);
  write(join(home, "notes.md"), "NOTES\n");
  const wsPolicy = () => groupPathPolicy({
    workspaceDir: home,
    privateDir: join(home, "memory", "private"),
    homeSceneDir: join(home, "home"),
    tomoHome: home,
    dataDirs: [join(home, "data")],
    userHome: fx.userHome,
  });

  it.each(Object.keys(files))("file tools cannot read %s", (rel) => {
    expect(groupPathDenial("Read", { file_path: join(home, rel) }, home, wsPolicy())).not.toBeNull();
  });

  it("file tools read an ordinary file there", () => {
    expect(groupPathDenial("Read", { file_path: join(home, "notes.md") }, home, wsPolicy())).toBeNull();
  });

  it.runIf(sandboxRuns)("the shell cannot read any of them, at any spelling, and reads the rest", () => {
    const cmd = Object.keys(files).map((rel) => `cat ${q(join(home, rel))}`).join("; ");
    const r = run(`${cmd}; cat ${q(join(home, "notes.md"))}`, wsPolicy());
    for (const body of Object.values(files)) expect(r.out).not.toContain(`${body}-SECRET`);
    expect(r.out).toContain("NOTES");
    // A sibling created after the policy was built is covered by the prefix.
    write(join(home, "config.json.later"), "LATER-SECRET\n");
    expect(run(`cat ${q(join(home, "config.json.later"))}`, wsPolicy()).out).not.toContain("LATER-SECRET");
  });
});

describe("a protected entry in Tomo's home that is a symlink", () => {
  const home = join(fx.root, "linked-home");
  const ws = join(home, "workspace");
  const target = join(ws, "notes", "looks-harmless.json");
  write(target, "LINKED-SECRET\n");
  write(join(ws, "notes", "ok.md"), "OK\n");
  symlinkSync(target, join(home, "config.json"));
  const linkedPolicy = () => groupPathPolicy({
    workspaceDir: ws,
    privateDir: join(ws, "memory", "private"),
    homeSceneDir: join(ws, "home"),
    tomoHome: home,
    dataDirs: [join(home, "data")],
    userHome: fx.userHome,
  });

  it("denies the link's target too, for reads and writes", () => {
    expect(linkedPolicy().denyDirs).toContain(target);
    expect(groupPathDenial("Read", { file_path: target }, ws, linkedPolicy())).not.toBeNull();
    expect(groupPathDenial("Write", { file_path: target, content: "x" }, ws, linkedPolicy())).not.toBeNull();
    expect(groupPathDenial("Read", { file_path: join(ws, "notes", "ok.md") }, ws, linkedPolicy())).toBeNull();
  });

  it.runIf(sandboxRuns)("the shell can neither read nor write the target", () => {
    const r = run(`cat ${q(target)}; cat ${q(join(home, "config.json"))}; echo x >> ${q(target)}; cat ${q(join(ws, "notes", "ok.md"))}`, linkedPolicy());
    expect(r.out).not.toContain("LINKED-SECRET");
    expect(r.out).toContain("OK");
    expect(readFileSync(target, "utf8")).toBe("LINKED-SECRET\n");
  });

  it("a link whose target cannot be resolved fails closed: no file tools, no shell", () => {
    const dangling = join(fx.root, "dangling-home");
    mkdirSync(join(dangling, "workspace"), { recursive: true });
    symlinkSync(join(dangling, "nowhere"), join(dangling, "web-token"));
    const p = groupPathPolicy({
      workspaceDir: join(dangling, "workspace"),
      privateDir: join(dangling, "workspace", "memory", "private"),
      homeSceneDir: join(dangling, "workspace", "home"),
      tomoHome: dangling,
      dataDirs: [],
      userHome: fx.userHome,
    });
    expect(p.unresolvable).toContain("web-token");
    expect(groupPathDenial("Read", { file_path: join(dangling, "workspace", "a.md") }, join(dangling, "workspace"), p)).toMatch(/cannot be established/);
    // Past the presence check on every host, so it is the policy's own
    // `unresolvable` that withholds the shell, not a missing sandbox-exec.
    sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
    try {
      expect(sandboxedBashCommand("ls", p)).toBeNull();
      expect(sandboxedBashCommand("ls", groupPathPolicy({
        workspaceDir: fx.ws, privateDir: join(fx.ws, "memory", "private"), homeSceneDir: join(fx.ws, "home"),
        tomoHome: fx.tomoHome, dataDirs: [], userHome: fx.userHome,
      }))).not.toBeNull(); // control: a resolvable policy wraps
    } finally {
      sandboxPresence.reset();
    }
  });
});

describe.runIf(sandboxRuns)("ancestors of denied paths", () => {
  it("cannot rename memory/ (or the workspace) to walk private/ out from under its deny", () => {
    const r = run(`cd ${q(fx.ws)}; mv memory moved; echo "mv rc=$?"; cat moved/private/note.txt; mv ${q(fx.ws)} ${q(join(fx.tomoHome, "ws-moved"))}; echo "mv ws rc=$?"`);
    expect(r.out).toContain("mv rc=1");
    expect(r.out).toContain("mv ws rc=1");
    expect(r.out).not.toContain("PRIVATE-SECRET");
    expect(existsSync(join(fx.ws, "memory", "private", "note.txt"))).toBe(true);
    expect(run(`cat ${q(PRIVATE)}`).out).not.toContain("PRIVATE-SECRET");
  });

  it("still writes and creates the ancestors' other children", () => {
    const r = run(`echo fine > ${q(join(fx.ws, "foo.md"))} && mkdir -p ${q(join(fx.ws, "sub"))} && cat ${q(join(fx.ws, "foo.md"))}`);
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain("fine");
  });
});

describe.runIf(sandboxRuns)("memory/ is not writable from a group shell", () => {
  it("not by a redirection, and not by an interpreter the text filter cannot read", () => {
    run(`echo injected >> ${q(PUBLIC)}; python3 -c "open('${PUBLIC}','a').write('injected')"; echo x > ${q(join(fx.ws, "memory", "new.md"))}`);
    expect(readFileSync(PUBLIC, "utf8")).toBe("PUBLIC\n");
    expect(existsSync(join(fx.ws, "memory", "new.md"))).toBe(false);
    expect(run(`cat ${q(PUBLIC)}`).out).toContain("PUBLIC");
  });
});

describe("file tools and ancestors", () => {
  it("Write cannot target a directory above a protected path", async () => {
    expect(denied(await hook()({ tool_name: "Write", tool_input: { file_path: join(fx.ws, "memory"), content: "x" } }))).toBe(true);
    expect(await hook()({ tool_name: "Write", tool_input: { file_path: join(fx.ws, "new.md"), content: "x" } })).toEqual({});
  });

  it("Write cannot reach memory/: the memory tools write it", async () => {
    for (const file of ["MEMORY.md", "topic.md", join("groups", "telegram_-100", "x.md"), join("incoming-files", "x.txt")]) {
      expect(denied(await hook()({ tool_name: "Write", tool_input: { file_path: join(fx.ws, "memory", file), content: "x" } })), file).toBe(true);
    }
  });
});

describe("protected entries whose name differs only in case", () => {
  const home = join(fx.root, "case-home");
  const target = join(home, "notes", "target.json");
  write(join(home, "notes", "plain.md"), "PLAIN\n");
  write(target, "CASE-LINK-SECRET\n");
  write(join(home, "Config.json.upper"), "CASE-SECRET\n");
  symlinkSync(target, join(home, "CONFIG.json.bak"));
  // U+017F LATIN SMALL LETTER LONG S folds (NFKC) to "s": a Unicode-equivalent
  // spelling of a protected prefix must be found too.
  const unicodeTarget = join(home, "notes", "unicode-target.json");
  write(unicodeTarget, "UNICODE-LINK-SECRET\n");
  symlinkSync(unicodeTarget, join(home, "config.j\u017Fon.alt"));
  const casePolicy = () => groupPathPolicy({
    workspaceDir: home,
    privateDir: join(home, "memory", "private"),
    homeSceneDir: join(home, "home"),
    tomoHome: home,
    dataDirs: [],
    userHome: fx.userHome,
  });

  it("are found and denied, links included", () => {
    expect(casePolicy().denyDirs).toEqual(expect.arrayContaining([join(home, "Config.json.upper"), join(home, "CONFIG.json.bak"), target]));
    for (const p of [join(home, "Config.json.upper"), target]) {
      expect(groupPathDenial("Read", { file_path: p }, home, casePolicy()), p).not.toBeNull();
    }
    expect(groupPathDenial("Read", { file_path: join(home, "notes", "plain.md") }, home, casePolicy())).toBeNull();
  });

  it("include Unicode-equivalent spellings, whose link targets are denied", () => {
    expect(casePolicy().denyDirs).toEqual(expect.arrayContaining([unicodeTarget]));
    expect(groupPathDenial("Read", { file_path: unicodeTarget }, home, casePolicy())).not.toBeNull();
  });

  it.runIf(sandboxRuns)("are unreadable from the shell", () => {
    const r = run(`cat ${q(join(home, "Config.json.upper"))}; cat ${q(target)}; cat ${q(join(home, "notes", "plain.md"))}`, casePolicy());
    expect(r.out).not.toContain("CASE-SECRET");
    expect(r.out).not.toContain("CASE-LINK-SECRET");
    expect(r.out).toContain("PLAIN");
  });
});

describe("privateMemoryBarFor with groupFullAccess", async () => {
  const { privateMemoryBarFor } = await import("../src/agent/private-memory-guard.js");
  it("a full-access turn is never barred; without it the bar is unchanged", () => {
    expect(privateMemoryBarFor(true, () => true, () => true)).toBeNull();
    expect(privateMemoryBarFor(false, () => false, () => true)).toBeNull();
    expect(privateMemoryBarFor(true, () => true, () => false)).toBe("group-session");
    expect(privateMemoryBarFor(true, () => true)).toBe("group-session");
    expect(privateMemoryBarFor(false, () => false, () => false)).toBe("summoned-turn");
    expect(privateMemoryBarFor(false, () => true, () => false)).toBeNull();
  });
});
