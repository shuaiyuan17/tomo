import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseBoolLike } from "../src/bool-like.js";
import { acquireMaintenanceLock, maintenanceLockPath } from "../src/db/lock.js";
import { opencodeRuntimeCheck, opencodeRuntimeProbe, renderDoctor, runDoctorChecks, type DoctorEnv } from "../src/cli/doctor.js";
import {
  acquireOpencodeLock, installOpencodeRuntime, opencodeEnabledInRawConfig, opencodeLockPath, opencodeSignInMayBeOpen, opencodeRuntimeDir, opencodeRuntimeSourceDir, opencodeRuntimeStatus,
  opencodeSdkEntry, removeOpencodeRuntime, OPENCODE_SDK_VERSION, type OpencodeRuntimeStatus, type RunResult,
} from "../src/runtime/opencode/install.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONTRIB = join(REPO_ROOT, "contrib", "opencode-runtime");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf-8"));

let home = "";
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "tomo-opencode-install-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

const tomoHome = () => join(home, ".tomo");
const runtimeDir = () => opencodeRuntimeDir(tomoHome());

/**
 * `npm ci` as far as the installer can tell: it empties `node_modules` where it
 * is run (through a link, if that is what is there, as the real one does),
 * then leaves the SDK's package.json and the entry it names.
 */
function fakeNpm(version = OPENCODE_SDK_VERSION, result: RunResult = { code: 0 }) {
  const calls: Array<{ command: string; args: string[]; cwd: string }> = [];
  const run = async (command: string, args: string[], cwd: string): Promise<RunResult> => {
    calls.push({ command, args, cwd });
    const modules = join(cwd, "node_modules");
    if (existsSync(modules)) for (const entry of readdirSync(modules)) rmSync(join(modules, entry), { recursive: true, force: true });
    const pkg = join(modules, "@opencode", "sdk");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@opencode/sdk", version, exports: { ".": { import: "./dist/index.js" } } }));
    writeFileSync(join(pkg, "dist", "index.js"), "export {};\n");
    return result;
  };
  return { run, calls };
}

/** A folder of pin files that depends on `spec`. */
function sourceDir(spec: string): string {
  const dir = join(home, "source");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "@opencode/sdk": spec } }));
  writeFileSync(join(dir, "package-lock.json"), "{}");
  return dir;
}

describe("the pin in contrib/opencode-runtime", () => {
  const pkg = readJson(join(CONTRIB, "package.json"));
  const lock = readJson(join(CONTRIB, "package-lock.json"));

  it("is the version this build names, exactly, in both files", () => {
    expect(pkg.dependencies).toEqual({ "@opencode/sdk": OPENCODE_SDK_VERSION });
    expect(lock.packages[""].dependencies).toEqual({ "@opencode/sdk": OPENCODE_SDK_VERSION });
    expect(lock.packages["node_modules/@opencode/sdk"].version).toBe(OPENCODE_SDK_VERSION);
    expect(opencodeRuntimeSourceDir()).toBe(CONTRIB);
  });

  it("is a private ESM package for Node 24 or newer", () => {
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe("module");
    expect(pkg.engines.node).toBe(">=24.0.0");
  });

  it("locks every package to a registry tarball and its hash", () => {
    const entries = Object.entries(lock.packages as Record<string, { resolved?: string; integrity?: string }>).filter(([key]) => key !== "");
    expect(entries.length).toBeGreaterThan(100);
    for (const [key, entry] of entries) {
      expect(entry.resolved, key).toMatch(/^https:\/\/registry\.npmjs\.org\//);
      expect(entry.integrity, key).toMatch(/^sha512-/);
    }
  });

  it("is not a dependency of tomo-ai, and nothing under src/ imports it", () => {
    const own = readJson(join(REPO_ROOT, "package.json"));
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      expect(Object.keys(own[field] ?? {}).filter((name) => name.startsWith("@opencode/")), field).toEqual([]);
    }
    expect(Object.keys(readJson(join(REPO_ROOT, "package-lock.json")).packages).filter((key) => key.includes("@opencode/"))).toEqual([]);
    const importing = (readdirSync(join(REPO_ROOT, "src"), { recursive: true }) as string[])
      .filter((file) => /\.tsx?$/.test(file))
      .filter((file) => /(?:from|import)\s*\(?\s*["']@opencode\//.test(readFileSync(join(REPO_ROOT, "src", file), "utf-8")));
    expect(importing).toEqual([]);
  });
});

describe("installOpencodeRuntime", () => {
  const staging = () => `${runtimeDir()}.staging`;
  const leftovers = () => readdirSync(dirname(runtimeDir())).filter((name) => name !== "runtime" && name !== "runtime.lock");

  it("runs npm ci without scripts in a staging folder, then puts the result in a 0700 folder that reads as installed", async () => {
    const npm = fakeNpm();
    const result = await installOpencodeRuntime(tomoHome(), { run: npm.run });
    expect(result).toEqual({ changed: true, status: { state: "installed", dir: runtimeDir(), pinned: OPENCODE_SDK_VERSION, version: OPENCODE_SDK_VERSION } });
    expect(npm.calls).toEqual([{ command: "npm", args: ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], cwd: staging() }]);
    for (const file of ["package.json", "package-lock.json"]) {
      expect(readFileSync(join(runtimeDir(), file), "utf-8")).toBe(readFileSync(join(CONTRIB, file), "utf-8"));
    }
    expect(statSync(runtimeDir()).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(runtimeDir())).mode & 0o777).toBe(0o700);
    expect(opencodeSdkEntry(runtimeDir())).toBe(join(runtimeDir(), "node_modules", "@opencode", "sdk", "dist", "index.js"));
    expect(leftovers()).toEqual([]);
  });

  it("does nothing when the pinned version is already installed, unless forced", async () => {
    await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run });
    writeFileSync(join(runtimeDir(), "mine.txt"), "still the first install");
    const again = fakeNpm();
    expect(await installOpencodeRuntime(tomoHome(), { run: again.run })).toMatchObject({ changed: false, status: { state: "installed" } });
    expect(again.calls).toEqual([]);
    expect(existsSync(join(runtimeDir(), "mine.txt"))).toBe(true);

    expect(await installOpencodeRuntime(tomoHome(), { run: again.run, force: true })).toMatchObject({ changed: true, status: { state: "installed" } });
    expect(again.calls.length).toBe(1);
    expect(existsSync(join(runtimeDir(), "mine.txt"))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("refuses pin files that are not this build's exact version, before npm runs", async () => {
    for (const spec of ["2.5.0", `^${OPENCODE_SDK_VERSION}`, "latest"]) {
      const npm = fakeNpm();
      await expect(installOpencodeRuntime(tomoHome(), { run: npm.run, sourceDir: sourceDir(spec) })).rejects.toThrow(/needs exactly/);
      expect(npm.calls).toEqual([]);
      expect(existsSync(runtimeDir())).toBe(false);
    }
  });

  it("never runs npm where a link named node_modules is: what the link points at keeps its files", async () => {
    const victim = join(home, "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "keep.txt"), "not Tomo's");
    mkdirSync(runtimeDir(), { recursive: true });
    symlinkSync(victim, join(runtimeDir(), "node_modules"));
    // With a marker and the SDK behind the link, it would even look installed.
    expect(opencodeRuntimeStatus(tomoHome())).toMatchObject({ state: "broken", detail: "the install did not finish" });
    writeFileSync(join(runtimeDir(), "tomo-install.json"), JSON.stringify({ version: OPENCODE_SDK_VERSION }));
    expect(opencodeRuntimeStatus(tomoHome())).toMatchObject({ state: "broken", detail: "node_modules is not a folder" });

    expect((await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run })).status.state).toBe("installed");
    expect(readFileSync(join(victim, "keep.txt"), "utf-8")).toBe("not Tomo's");
    expect(readdirSync(victim)).toEqual(["keep.txt"]);
    expect(lstatSync(join(runtimeDir(), "node_modules")).isDirectory()).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it("refuses a link where data/opencode should be, and replaces a link at runtime/ without touching what it points at", async () => {
    const elsewhere = join(home, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o755 });
    writeFileSync(join(elsewhere, "package.json"), "someone else's");
    const untouched = () => {
      expect(readdirSync(elsewhere)).toEqual(["package.json"]);
      expect(readFileSync(join(elsewhere, "package.json"), "utf-8")).toBe("someone else's");
      expect(statSync(elsewhere).mode & 0o777).toBe(0o755);
    };

    mkdirSync(join(tomoHome(), "data"), { recursive: true });
    symlinkSync(elsewhere, dirname(runtimeDir()));
    const npm = fakeNpm();
    await expect(installOpencodeRuntime(tomoHome(), { run: npm.run })).rejects.toThrow(/is not a folder \(it is a link\)/);
    await expect(removeOpencodeRuntime(tomoHome())).rejects.toThrow(/is a link/);
    expect(npm.calls).toEqual([]);
    untouched();

    rmSync(dirname(runtimeDir()));
    mkdirSync(dirname(runtimeDir()));
    symlinkSync(elsewhere, runtimeDir());
    expect((await installOpencodeRuntime(tomoHome(), { run: npm.run })).status.state).toBe("installed");
    expect(lstatSync(runtimeDir()).isDirectory()).toBe(true);
    untouched();
  });

  it("refuses a link where its lock file should be, and creates nothing behind it", async () => {
    const target = join(home, "not-there.db");
    mkdirSync(runtimeDir(), { recursive: true });
    symlinkSync(target, join(dirname(runtimeDir()), "runtime.lock"));
    const npm = fakeNpm();
    await expect(installOpencodeRuntime(tomoHome(), { run: npm.run })).rejects.toThrow(/runtime\.lock is not a plain file/);
    await expect(removeOpencodeRuntime(tomoHome())).rejects.toThrow(/runtime\.lock is not a plain file/);
    expect(npm.calls).toEqual([]);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(runtimeDir())).toBe(true);
  });

  it("starts from a staging folder of its own: a stale one, or a link left under its name, is cleared and not followed", async () => {
    const victim = join(home, "victim");
    mkdirSync(join(victim, "node_modules"), { recursive: true });
    writeFileSync(join(victim, "node_modules", "keep.txt"), "not Tomo's");
    mkdirSync(dirname(runtimeDir()), { recursive: true });
    for (const stale of [staging(), `${runtimeDir()}.old`]) {
      symlinkSync(victim, stale);
      expect((await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run, force: true })).status.state).toBe("installed");
      expect(readdirSync(join(victim, "node_modules"))).toEqual(["keep.txt"]);
      expect(leftovers()).toEqual([]);
    }
    // A real folder from a run that was killed, with an .npmrc in it: gone before npm starts.
    mkdirSync(join(staging(), "node_modules", "junk"), { recursive: true });
    writeFileSync(join(staging(), ".npmrc"), "registry=https://example.invalid/\n");
    const npm = fakeNpm();
    const run = async (command: string, args: string[], cwd: string) => {
      expect(readdirSync(cwd).sort()).toEqual(["package-lock.json", "package.json"]);
      return npm.run(command, args, cwd);
    };
    expect((await installOpencodeRuntime(tomoHome(), { run, force: true })).status.state).toBe("installed");
    expect(existsSync(join(runtimeDir(), ".npmrc"))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("puts back an install that a killed run left aside between the two renames of its swap", async () => {
    await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run });
    writeFileSync(join(runtimeDir(), "mine.txt"), "the first install");
    renameSync(runtimeDir(), `${runtimeDir()}.old`);
    // The finished tree that never got its rename is there as well.
    await fakeNpm().run("npm", [], staging());
    expect(opencodeRuntimeStatus(tomoHome()).state).toBe("missing");
    const npm = fakeNpm();
    expect(await installOpencodeRuntime(tomoHome(), { run: npm.run })).toMatchObject({ changed: false, status: { state: "installed" } });
    expect(npm.calls).toEqual([]);
    expect(readFileSync(join(runtimeDir(), "mine.txt"), "utf-8")).toBe("the first install");
    expect(leftovers()).toEqual([]);
    // Killed after the second rename instead: the old tree is still aside, and the next install clears it.
    mkdirSync(`${runtimeDir()}.old`);
    expect((await installOpencodeRuntime(tomoHome(), { run: npm.run })).changed).toBe(false);
    expect(leftovers()).toEqual([]);
    // And when the new install fails instead, the old one is still what is there.
    renameSync(runtimeDir(), `${runtimeDir()}.old`);
    await expect(installOpencodeRuntime(tomoHome(), { run: fakeNpm(OPENCODE_SDK_VERSION, { code: 1 }).run, force: true })).rejects.toThrow(/npm ci failed/);
    expect(readFileSync(join(runtimeDir(), "mine.txt"), "utf-8")).toBe("the first install");
    expect(leftovers()).toEqual([]);
  });

  it("removes what a killed run left beside the runtime, too", async () => {
    mkdirSync(`${runtimeDir()}.staging`, { recursive: true });
    expect(await removeOpencodeRuntime(tomoHome())).toBe(true);
    expect(leftovers()).toEqual([]);
    expect(await removeOpencodeRuntime(tomoHome())).toBe(false);
  });

  it("does not install, reinstall or remove while a sign-in or a restore holds OpenCode's lock", async () => {
    await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run });
    expect(opencodeSignInMayBeOpen(tomoHome())).toBe(false);
    const open = acquireOpencodeLock(tomoHome());
    expect(open).not.toBeNull();
    expect(opencodeSignInMayBeOpen(tomoHome())).toBe(true);
    const npm = fakeNpm();

    await expect(installOpencodeRuntime(tomoHome(), { run: npm.run, force: true })).rejects.toThrow(/the OpenCode runtime is in use: another `tomo runtime` command, a ChatGPT sign-in \(`tomo login openai`\) or `tomo backup restore` is working on it \(.*\.tomo\/opencode\.lock is locked\)/);
    await expect(installOpencodeRuntime(tomoHome(), { run: npm.run })).rejects.toThrow(/is in use/);
    await expect(removeOpencodeRuntime(tomoHome())).rejects.toThrow(/is in use/);
    expect(npm.calls).toEqual([]);
    expect(opencodeRuntimeStatus(tomoHome()).state).toBe("installed");
    expect(existsSync(staging())).toBe(false);

    open?.release();
    expect(opencodeSignInMayBeOpen(tomoHome())).toBe(false);
    expect((await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run, force: true })).changed).toBe(true);
    expect(await removeOpencodeRuntime(tomoHome())).toBe(true);
  });

  it("does not replace or remove an installed runtime while Tomo runs: a running daemon may have it loaded", async () => {
    const daemon = acquireMaintenanceLock(maintenanceLockPath(tomoHome()));
    expect(daemon).not.toBeNull();
    // A first install: no daemon can have loaded what was not there.
    expect((await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run })).changed).toBe(true);
    writeFileSync(join(runtimeDir(), "mine.txt"), "what the daemon loaded");
    const npm = fakeNpm();

    await expect(installOpencodeRuntime(tomoHome(), { run: npm.run, force: true })).rejects.toThrow(/Tomo is running.*\.tomo\/tomo\.lock is locked.*`tomo stop`/);
    await expect(removeOpencodeRuntime(tomoHome())).rejects.toThrow(/Tomo is running/);
    expect(npm.calls).toEqual([]);
    expect(existsSync(join(runtimeDir(), "mine.txt"))).toBe(true);
    expect(leftovers()).toEqual([]);
    // Not forced and already installed: nothing to replace, so nothing to refuse.
    expect((await installOpencodeRuntime(tomoHome(), { run: npm.run })).changed).toBe(false);

    daemon?.release();
    expect((await installOpencodeRuntime(tomoHome(), { run: npm.run, force: true })).changed).toBe(true);
    expect(await removeOpencodeRuntime(tomoHome())).toBe(true);
  });

  it("a first install refused by the lock makes nothing under data/: a restore may be about to swap it", async () => {
    const held = acquireOpencodeLock(tomoHome());
    const npm = fakeNpm();
    await expect(installOpencodeRuntime(tomoHome(), { run: npm.run })).rejects.toThrow(/is in use/);
    expect(npm.calls).toEqual([]);
    expect(existsSync(join(tomoHome(), "data"))).toBe(false);
    // The lock and, while it is held, SQLite's journal beside it; nothing of the install.
    expect(readdirSync(tomoHome()).sort()).toEqual(["opencode.lock", "opencode.lock-journal"]);
    held?.release();
    expect(readdirSync(tomoHome())).toEqual(["opencode.lock"]);
  });

  it("does not start while a restore runs, though the restore did not take OpenCode's lock; a restore lock its process left behind does not stop it", async () => {
    mkdirSync(tomoHome(), { recursive: true });
    // A restore that is running: this very process holds the lock.
    writeFileSync(join(tomoHome(), "restore.lock"), `${process.pid}\n`);
    const npm = fakeNpm();
    await expect(installOpencodeRuntime(tomoHome(), { run: npm.run })).rejects.toThrow(
      `\`tomo backup restore\` is running (pid ${process.pid}) and may be about to swap data/. Let it finish and run this again (if no restore is running, remove ${join(tomoHome(), "restore.lock")})`,
    );
    expect(npm.calls).toEqual([]);
    // Its lock, which the restore will see and take; nothing under data/.
    expect(readdirSync(tomoHome()).sort()).toEqual(["opencode.lock", "restore.lock"]);

    // The restore was killed: its pid is gone, and the install goes ahead.
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(join(tomoHome(), "restore.lock"), `${dead}\n`);
    expect((await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run })).changed).toBe(true);
    expect(opencodeRuntimeStatus(tomoHome()).state).toBe("installed");
  });

  it("does not start when it cannot tell whether a restore runs: a restore lock it cannot read, or one with no pid in it", async () => {
    mkdirSync(tomoHome(), { recursive: true });
    const lockPath = join(tomoHome(), "restore.lock");
    const npm = fakeNpm();
    for (const make of [() => writeFileSync(lockPath, "garbled\n"), () => writeFileSync(lockPath, ""), () => writeFileSync(lockPath, "12abc\n"), () => mkdirSync(lockPath)]) {
      rmSync(lockPath, { recursive: true, force: true });
      make();
      const refusal = await installOpencodeRuntime(tomoHome(), { run: npm.run }).then(() => "", (err: Error) => err.message);
      expect(refusal.startsWith("cannot tell whether `tomo backup restore` is running: ")).toBe(true);
      expect(refusal.endsWith(`. If no restore is running, remove ${lockPath} and run this again`)).toBe(true);
      expect(existsSync(join(tomoHome(), "data"))).toBe(false);
    }
    expect(npm.calls).toEqual([]);
    rmSync(lockPath, { recursive: true, force: true });
    expect((await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run })).changed).toBe(true);
  });

  it("keeps its lock in the Tomo home, where swapping data/ away does not take it from its holder", () => {
    expect(opencodeLockPath(tomoHome())).toBe(join(tomoHome(), "opencode.lock"));
    mkdirSync(join(tomoHome(), "data", "opencode"), { recursive: true });
    const held = acquireOpencodeLock(tomoHome());
    // What a restore does: the live data/ aside, another tree in its place.
    renameSync(join(tomoHome(), "data"), join(tomoHome(), "data.aside"));
    mkdirSync(join(tomoHome(), "data", "opencode"), { recursive: true });
    expect(acquireOpencodeLock(tomoHome())).toBeNull();
    rmSync(join(tomoHome(), "data.aside"), { recursive: true });
    expect(acquireOpencodeLock(tomoHome())).toBeNull();
    held?.release();
    const next = acquireOpencodeLock(tomoHome());
    expect(next).not.toBeNull();
    next?.release();
  });

  it("a holder that is killed leaves an empty lock file that the next command takes", async () => {
    mkdirSync(tomoHome(), { recursive: true });
    const script = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec("BEGIN EXCLUSIVE"); process.stdout.write("held\\n"); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["-e", script, opencodeLockPath(tomoHome())], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve, reject) => { child.stdout.once("data", () => resolve()); child.once("exit", () => reject(new Error("the holder did not start"))); });
      expect(acquireOpencodeLock(tomoHome())).toBeNull();
      await expect(installOpencodeRuntime(tomoHome(), { run: fakeNpm().run })).rejects.toThrow(/is in use/);
      const gone = new Promise<void>((resolve) => { child.removeAllListeners("exit"); child.once("exit", () => resolve()); });
      child.kill("SIGKILL");
      await gone;
      // What a killed holder leaves: the empty lock file and the journal it had open. Neither holds anything.
      expect(statSync(opencodeLockPath(tomoHome())).size).toBe(0);
      expect(readdirSync(tomoHome()).sort()).toEqual(["opencode.lock", "opencode.lock-journal"]);
      expect((await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run })).changed).toBe(true);
      // And the next holder clears the journal away when it lets go.
      expect(readdirSync(tomoHome()).sort()).toEqual(["data", "opencode.lock"]);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("looks at the lock without making anything, says nothing of a sign-in on an install without the runtime, and refuses a lock that is not a plain file", () => {
    expect(opencodeSignInMayBeOpen(tomoHome())).toBe(false);
    expect(existsSync(tomoHome())).toBe(false);
    // Held (as a first install holds it before it has made data/opencode), but there is no runtime here to sign in to.
    const held = acquireOpencodeLock(tomoHome());
    expect(opencodeSignInMayBeOpen(tomoHome())).toBe(false);
    held?.release();

    rmSync(opencodeLockPath(tomoHome()));
    const target = join(home, "elsewhere.lock");
    symlinkSync(target, opencodeLockPath(tomoHome()));
    expect(() => acquireOpencodeLock(tomoHome())).toThrow(/opencode\.lock is not a plain file/);
    expect(opencodeSignInMayBeOpen(tomoHome())).toBe(false);
    expect(existsSync(target)).toBe(false);
  });

  it("lets only one install or remove work on the folder at a time", async () => {
    const npm = fakeNpm();
    let release: () => void = () => {};
    const first = installOpencodeRuntime(tomoHome(), {
      run: async (...args) => { await new Promise<void>((resolve) => { release = resolve; }); return npm.run(...args); },
    });
    await expect(installOpencodeRuntime(tomoHome(), { run: fakeNpm().run })).rejects.toThrow(/another `tomo runtime` command/);
    // Also on a first install, when there is no runtime/ yet for a remove to find.
    expect(existsSync(runtimeDir())).toBe(false);
    await expect(removeOpencodeRuntime(tomoHome())).rejects.toThrow(/another `tomo runtime` command/);
    release();
    expect((await first).status.state).toBe("installed");
    // And the lock is let go: the next one runs.
    expect((await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run, force: true })).changed).toBe(true);
  });

  it.each([
    ["npm fails", OPENCODE_SDK_VERSION, { code: 1 }, /npm ci failed \(exit 1\)/],
    ["npm does not start", OPENCODE_SDK_VERSION, { code: null, error: "spawn npm ENOENT" }, /npm did not start \(spawn npm ENOENT\)/],
    ["npm is stopped by a signal", OPENCODE_SDK_VERSION, { code: null, signal: "SIGTERM" }, /npm was stopped by SIGTERM/],
    ["npm installs another version", "2.4.0", { code: 0 }, /it installed @opencode\/sdk 2\.4\.0, not/],
  ] as Array<[string, string, RunResult, RegExp]>)("when %s it throws, and the install that was there still works", async (_name, version, result, message) => {
    // With nothing there before, nothing is there after.
    await expect(installOpencodeRuntime(tomoHome(), { run: fakeNpm(version, result).run })).rejects.toThrow(message);
    expect(opencodeRuntimeStatus(tomoHome()).state).toBe("missing");
    expect(leftovers()).toEqual([]);

    await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run });
    writeFileSync(join(runtimeDir(), "mine.txt"), "the first install");
    await expect(installOpencodeRuntime(tomoHome(), { run: fakeNpm(version, result).run, force: true })).rejects.toThrow(message);
    expect(opencodeRuntimeStatus(tomoHome()).state).toBe("installed");
    expect(readFileSync(join(runtimeDir(), "mine.txt"), "utf-8")).toBe("the first install");
    expect(leftovers()).toEqual([]);
  });

  it("does not call an install finished when the SDK's entry file is not there", async () => {
    const npm = fakeNpm();
    const run = async (command: string, args: string[], cwd: string) => {
      const result = await npm.run(command, args, cwd);
      rmSync(join(cwd, "node_modules", "@opencode", "sdk", "dist", "index.js"));
      return result;
    };
    await expect(installOpencodeRuntime(tomoHome(), { run })).rejects.toThrow(/has no entry file/);
    expect(opencodeRuntimeStatus(tomoHome()).state).toBe("missing");
  });
});

describe("opencodeRuntimeStatus", () => {
  it("is missing when nothing is there", () => {
    expect(opencodeRuntimeStatus(tomoHome())).toEqual({ state: "missing", dir: runtimeDir(), pinned: OPENCODE_SDK_VERSION });
  });

  it("is outdated when a finished install holds another version", async () => {
    await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run });
    // What a Tomo with an older pin left: its packages and its marker.
    await fakeNpm("2.4.0").run("npm", [], runtimeDir());
    writeFileSync(join(runtimeDir(), "tomo-install.json"), JSON.stringify({ package: "@opencode/sdk", version: "2.4.0" }));
    expect(opencodeRuntimeStatus(tomoHome())).toMatchObject({ state: "outdated", version: "2.4.0", pinned: OPENCODE_SDK_VERSION });
  });

  it("is broken when something where the folders should be is in the way", () => {
    mkdirSync(join(tomoHome(), "data"), { recursive: true });
    writeFileSync(dirname(runtimeDir()), "a file, not a folder");
    expect(opencodeRuntimeStatus(tomoHome()).state).toBe("broken");
  });

  it("is broken for a link where a folder should be, even one to a finished install or to nothing", async () => {
    await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run });
    const real = join(home, "real");
    for (const linked of [runtimeDir(), dirname(runtimeDir())]) {
      // Move the finished install aside and link to it: what the installer would refuse to manage.
      rmSync(real, { recursive: true, force: true });
      renameSync(linked, real);
      symlinkSync(real, linked);
      expect(opencodeRuntimeStatus(tomoHome()), linked).toMatchObject({ state: "broken", detail: `${linked} is not a folder` });
      rmSync(linked);
      symlinkSync(join(home, "nowhere"), linked);
      expect(opencodeRuntimeStatus(tomoHome()), linked).toMatchObject({ state: "broken" });
      rmSync(linked);
      renameSync(real, linked);
      expect(opencodeRuntimeStatus(tomoHome()).state).toBe("installed");
    }
  });

  it("is broken, not installed, for an install that did not finish or cannot be read", async () => {
    // The packages are there but npm never finished: no marker.
    await fakeNpm().run("npm", [], runtimeDir());
    expect(opencodeRuntimeStatus(tomoHome())).toMatchObject({ state: "broken", detail: "the install did not finish" });
    // An empty folder is not "missing" either.
    rmSync(join(runtimeDir(), "node_modules"), { recursive: true });
    expect(opencodeRuntimeStatus(tomoHome()).state).toBe("broken");

    await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run });
    const sdk = join(runtimeDir(), "node_modules", "@opencode", "sdk", "package.json");
    // The packages changed under the marker: not the install that was checked.
    const good = readFileSync(sdk, "utf-8");
    writeFileSync(sdk, good.replace(OPENCODE_SDK_VERSION, "2.4.0"));
    expect(opencodeRuntimeStatus(tomoHome())).toMatchObject({ state: "broken", detail: "what is installed is not what the install left" });
    writeFileSync(sdk, good);
    for (const marker of ["null", "{}", JSON.stringify({ package: "@opencode/sdk", version: "2.4.0" }), "{ nope"]) {
      writeFileSync(join(runtimeDir(), "tomo-install.json"), marker);
      expect(opencodeRuntimeStatus(tomoHome()).state, marker).toBe("broken");
    }
    writeFileSync(join(runtimeDir(), "tomo-install.json"), JSON.stringify({ package: "@opencode/sdk", version: OPENCODE_SDK_VERSION }));
    expect(opencodeRuntimeStatus(tomoHome()).state).toBe("installed");
    rmSync(join(dirname(sdk), "dist", "index.js"));
    expect(opencodeRuntimeStatus(tomoHome())).toMatchObject({ state: "broken", detail: "@opencode/sdk has no entry file" });
    writeFileSync(sdk, "{ not json");
    expect(opencodeRuntimeStatus(tomoHome()).state).toBe("broken");
    writeFileSync(sdk, JSON.stringify({ name: "@opencode/sdk" }));
    expect(opencodeRuntimeStatus(tomoHome())).toMatchObject({ state: "broken", detail: "@opencode/sdk has no version" });
    rmSync(sdk);
    expect(opencodeRuntimeStatus(tomoHome())).toMatchObject({ state: "broken", detail: "@opencode/sdk is not in it" });
  });
});

describe("removeOpencodeRuntime", () => {
  it("deletes the packages and nothing beside them", async () => {
    expect(await removeOpencodeRuntime(tomoHome())).toBe(false);
    await installOpencodeRuntime(tomoHome(), { run: fakeNpm().run });
    const sessions = join(dirname(runtimeDir()), "sessions.db");
    writeFileSync(sessions, "the runtime's own state");
    expect(await removeOpencodeRuntime(tomoHome())).toBe(true);
    expect(existsSync(runtimeDir())).toBe(false);
    expect(readFileSync(sessions, "utf-8")).toBe("the runtime's own state");
    expect(opencodeRuntimeStatus(tomoHome()).state).toBe("missing");
  });
});

describe("tomo doctor and the OpenCode runtime", () => {
  const env: DoctorEnv = {
    nodeVersion: "v24.1.0", platform: "linux", darwinMajor: null, configIssues: [], authMethod: "subscription", authError: null,
    owner: { name: "sam", telegram: ["111"], imessage: [] },
    telegramToken: "123:abc", imessageEnabled: false, imsgCliPath: "imsg", webEnabled: false,
    claudeAuth: async () => ({ kind: "logged-in", method: "Claude account" }),
    telegramGetMe: async () => ({ kind: "ok", username: "tomo_bot", id: 1 }),
    imsgVersion: async () => null, chatDbReadError: () => null, terminalApp: "Terminal", daemonPid: 42,
    startupReport: null, imessageChecks: null, ignoredDms: { telegram: [] }, webState: null, now: 1_000,
    autostart: { supported: false, enabled: false, drift: null, reinstallCommand: "" },
  };
  const installed: OpencodeRuntimeStatus = { state: "installed", dir: "/r", pinned: OPENCODE_SDK_VERSION, version: OPENCODE_SDK_VERSION };

  it.each([
    ["no config file", () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }],
    ["a config that is not JSON", () => "{ nope"],
    ["an empty config", () => "{}"],
    ["no runtimes.opencode", () => JSON.stringify({ runtimes: {} })],
    ["the switch off", () => JSON.stringify({ runtimes: { opencode: { enabled: false } } })],
    ["a switch the config refuses (and so leaves off)", () => JSON.stringify({ runtimes: { opencode: { enabled: "maybe" } } })],
    ["the switch off, spelled as a word", () => JSON.stringify({ runtimes: { opencode: { enabled: "off" } } })],
    ["runtimes as a list", () => JSON.stringify({ runtimes: [{ opencode: { enabled: true } }] })],
  ])("says nothing about it with %s: the output is what it was before the runtime existed", async (_name, readConfig) => {
    let asked = 0;
    const probe = opencodeRuntimeProbe(readConfig, () => { asked++; return installed; });
    expect(probe).toBeUndefined();
    const withProbe = await runDoctorChecks({ ...env, ...(probe ? { opencodeRuntime: probe } : {}) });
    expect(withProbe).toEqual(await runDoctorChecks(env));
    expect(renderDoctor(withProbe).join("\n")).not.toMatch(/opencode/i);
    expect(asked).toBe(0);
  });

  it("reads the switch as the daemon's config does", () => {
    const enabled = (value: unknown) => opencodeEnabledInRawConfig({ runtimes: { opencode: { enabled: value } } });
    // What config.ts's boolLike takes for true (the same function: parseBoolLike).
    for (const on of [true, "true", "TRUE", " yes ", "on", "1"]) expect(enabled(on), JSON.stringify(on)).toBe(true);
    // False, and everything the config refuses and falls back from (to off).
    for (const off of [false, "false", "no", "off", "0", 1, 0, "enabled", "", null, undefined, {}, []]) expect(enabled(off), JSON.stringify(off)).toBe(false);
    for (const raw of [undefined, null, 1, "x", [], {}, { runtimes: null }, { runtimes: { opencode: true } }, { runtimes: { opencode: "yes" } }]) {
      expect(opencodeEnabledInRawConfig(raw), JSON.stringify(raw)).toBe(false);
    }
  });

  it("parseBoolLike is the one reading of a yes/no value", () => {
    expect([true, "yes", "On", "1", "true"].map(parseBoolLike)).toEqual([true, true, true, true, true]);
    expect([false, "no", "OFF", "0", "false"].map(parseBoolLike)).toEqual([false, false, false, false, false]);
    expect([1, 0, "maybe", "", null, undefined, {}].map(parseBoolLike)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  });

  it("has the line for a switch the config reads as on, however it is spelled", () => {
    for (const enabled of [true, "true", "yes", "on", "1"]) {
      expect(opencodeRuntimeProbe(() => JSON.stringify({ runtimes: { opencode: { enabled } } }), () => installed), JSON.stringify(enabled)).toBeDefined();
    }
  });

  it("adds one line when the switch is on: the version, or what to run", async () => {
    const on = () => JSON.stringify({ runtimes: { opencode: { enabled: true } } });
    const lines = async (status: OpencodeRuntimeStatus) => {
      const results = await runDoctorChecks({ ...env, opencodeRuntime: opencodeRuntimeProbe(on, () => status) });
      expect(results.length).toBe((await runDoctorChecks(env)).length + 1);
      return results.filter((r) => r.name === "OpenCode runtime");
    };
    expect(await lines(installed)).toEqual([{ name: "OpenCode runtime", status: "ok", detail: `@opencode/sdk ${OPENCODE_SDK_VERSION}` }]);
    for (const status of [
      { state: "missing", dir: "/r", pinned: OPENCODE_SDK_VERSION },
      { state: "outdated", dir: "/r", pinned: OPENCODE_SDK_VERSION, version: "2.4.0" },
      { state: "broken", dir: "/r", pinned: OPENCODE_SDK_VERSION, detail: "the install did not finish" },
    ] satisfies OpencodeRuntimeStatus[]) {
      const [line] = await lines(status);
      // A warning, not a failure: Tomo still runs on Claude without it.
      expect(line).toMatchObject({ status: "warn", fix: expect.stringContaining("tomo runtime install opencode") });
    }
    expect(opencodeRuntimeCheck(env)).toBeNull();
  });
});

describe("tomo runtime (the real CLI, on a throwaway home)", () => {
  function cli(...args: string[]): Promise<{ status: number; output: string }> {
    return new Promise((resolve) => {
      const child = execFile(process.execPath, ["--import", "tsx", join(REPO_ROOT, "src", "cli.ts"), ...args], {
        cwd: REPO_ROOT, env: { HOME: home, PATH: "/usr/bin:/bin" }, timeout: 60_000,
      }, (_err, stdout, stderr) => resolve({ status: child.exitCode ?? -1, output: stdout + stderr }));
    });
  }

  it("reports, removes, and refuses a runtime it does not know, without creating anything", async () => {
    const status = await cli("runtime", "status");
    expect(status).toEqual({ status: 0, output: expect.stringContaining(`OpenCode runtime: not installed (this Tomo uses @opencode/sdk ${OPENCODE_SDK_VERSION})`) });
    expect((await cli("runtime", "remove", "opencode")).output).toContain("Nothing to remove");
    const unknown = await cli("runtime", "install", "codex");
    expect(unknown.status).toBe(1);
    expect(unknown.output).toContain('Unknown runtime "codex"');
    expect(existsSync(join(tomoHome(), "data", "opencode"))).toBe(false);
  }, 180_000);
});
