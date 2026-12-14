// loadOpencode: which runtime it agrees to import, and what it does to the
// environment around the import. No OpenCode here: the import is injected.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OPENCODE_SDK_VERSION } from "../src/runtime/opencode/install.js";
import { loadOpencode, opencodeGlobalDirs, resetOpencodeLoadForTests } from "../src/runtime/opencode/load.js";

const XDG = ["XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME"] as const;
const SDK = { OpenCode: { create: async () => ({}) } };

let tmp = "";
let runtimeDir = "";
let dataDir = "";

/** A runtime folder holding only what the loader reads: the SDK's package.json and its entry file. */
function fakeRuntime(dir: string, version: string): void {
  const pkg = join(dir, "node_modules", "@opencode", "sdk");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@opencode/sdk", version, exports: { ".": { import: "./dist/index.js" } } }));
  writeFileSync(join(pkg, "dist", "index.js"), "export {};\n");
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tomo-opencode-load-"));
  runtimeDir = join(tmp, "runtime");
  dataDir = join(tmp, "data");
  fakeRuntime(runtimeDir, OPENCODE_SDK_VERSION);
  resetOpencodeLoadForTests();
});

afterEach(() => {
  resetOpencodeLoadForTests();
  rmSync(tmp, { recursive: true, force: true });
});

describe("loadOpencode", () => {
  it("points the four XDG roots, the temp folder and the home into the data dir while the import runs, from the installed entry by file URL", async () => {
    const env: NodeJS.ProcessEnv = { XDG_DATA_HOME: "/owner/data", PATH: "/bin", TMPDIR: "/owner/tmp" };
    const seen: Array<{ url: string; env: NodeJS.ProcessEnv }> = [];
    const module = await loadOpencode({ runtimeDir, dataDir, env, importModule: async (url) => { seen.push({ url, env: { ...env } }); return SDK; } });

    expect(module).toBe(SDK);
    const dirs = opencodeGlobalDirs(dataDir);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(pathToFileURL(join(runtimeDir, "node_modules", "@opencode", "sdk", "dist", "index.js")).href);
    expect(seen[0]!.env).toEqual({
      PATH: "/bin",
      XDG_DATA_HOME: join(dataDir, "xdg", "data"), XDG_CACHE_HOME: join(dataDir, "xdg", "cache"),
      XDG_CONFIG_HOME: join(dataDir, "xdg", "config"), XDG_STATE_HOME: join(dataDir, "xdg", "state"),
      OPENCODE_TEST_HOME: join(dataDir, "home"),
      TMPDIR: join(dataDir, "tmp"),
    });
    expect(env.TMPDIR).toBe("/owner/tmp");
    expect(dirs.tmp).toBe(seen[0]!.env.TMPDIR);
    expect(dirs.xdg.XDG_DATA_HOME).toBe(seen[0]!.env.XDG_DATA_HOME);
    // The folders exist before OpenCode is asked to use them.
    expect(readdirSync(join(dataDir, "xdg")).sort()).toEqual(["cache", "config", "data", "state"]);
    expect(readdirSync(dataDir).sort()).toEqual(["home", "tmp", "xdg"]);
  });

  it("puts the XDG variables back as they were, set or unset, and leaves the home variable", async () => {
    const env: NodeJS.ProcessEnv = { XDG_DATA_HOME: "/owner/data", XDG_STATE_HOME: "", PATH: "/bin" };
    await loadOpencode({ runtimeDir, dataDir, env, importModule: async () => SDK });
    expect(env).toEqual({ XDG_DATA_HOME: "/owner/data", XDG_STATE_HOME: "", PATH: "/bin", OPENCODE_TEST_HOME: join(dataDir, "home") });
    for (const name of XDG) expect(Object.hasOwn(env, name), name).toBe(name === "XDG_DATA_HOME" || name === "XDG_STATE_HOME");
  });

  it("puts them back when the import throws, and when the module is not the SDK", async () => {
    const env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: "/owner/config" };
    await expect(loadOpencode({ runtimeDir, dataDir, env, importModule: async () => { throw new Error("SyntaxError in the package"); } })).rejects.toThrow("SyntaxError in the package");
    expect(env).toEqual({ XDG_CONFIG_HOME: "/owner/config", OPENCODE_TEST_HOME: join(dataDir, "home") });

    await expect(loadOpencode({ runtimeDir, dataDir, env, importModule: async () => ({ OpenCode: {} }) })).rejects.toThrow(/has no OpenCode\.create/);
    expect(env.XDG_CONFIG_HOME).toBe("/owner/config");
    expect(XDG.filter((name) => name !== "XDG_CONFIG_HOME" && Object.hasOwn(env, name))).toEqual([]);
  });

  it("refuses another version before importing anything or touching the environment", async () => {
    fakeRuntime(runtimeDir, "2.5.2");
    const env: NodeJS.ProcessEnv = {};
    let imported = false;
    await expect(loadOpencode({ runtimeDir, dataDir, env, importModule: async () => { imported = true; return SDK; } }))
      .rejects.toThrow(new RegExp(`is version 2\\.5\\.2, and this Tomo runs on exactly ${OPENCODE_SDK_VERSION.replaceAll(".", "\\.")}`));
    expect(imported).toBe(false);
    expect(env).toEqual({});
  });

  it("refuses a runtime that is not installed", async () => {
    let imported = false;
    await expect(loadOpencode({ runtimeDir: join(tmp, "nothing"), dataDir, env: {}, importModule: async () => { imported = true; return SDK; } })).rejects.toThrow();
    expect(imported).toBe(false);
  });

  it("imports once per process: the same folders give the same module, other folders are refused", async () => {
    let imports = 0;
    const importModule = async () => { imports += 1; return SDK; };
    const first = await loadOpencode({ runtimeDir, dataDir, env: {}, importModule });
    expect(await loadOpencode({ runtimeDir, dataDir, env: {}, importModule })).toBe(first);
    expect(imports).toBe(1);
    await expect(loadOpencode({ runtimeDir, dataDir: join(tmp, "elsewhere"), env: {}, importModule })).rejects.toThrow(/already loaded from another folder/);
    expect(imports).toBe(1);
  });

  it("can be tried again after a load that failed, with the same folders only: the import that began may have fixed them", async () => {
    let imports = 0;
    await expect(loadOpencode({ runtimeDir, dataDir, env: {}, importModule: async () => { imports += 1; throw new Error("first"); } })).rejects.toThrow("first");
    await expect(loadOpencode({ runtimeDir, dataDir: join(tmp, "elsewhere"), env: {}, importModule: async () => { imports += 1; return SDK; } })).rejects.toThrow(/already loaded from another folder/);
    expect(imports).toBe(1);
    expect(await loadOpencode({ runtimeDir, dataDir, env: {}, importModule: async () => SDK })).toBe(SDK);
  });

  it("a load refused before any import (another version) leaves the folders open", async () => {
    fakeRuntime(runtimeDir, "2.5.2");
    await expect(loadOpencode({ runtimeDir, dataDir, env: {}, importModule: async () => SDK })).rejects.toThrow(/is version 2\.5\.2/);
    const other = join(tmp, "other-runtime");
    fakeRuntime(other, OPENCODE_SDK_VERSION);
    expect(await loadOpencode({ runtimeDir: other, dataDir: join(tmp, "elsewhere"), env: {}, importModule: async () => SDK })).toBe(SDK);
  });
});

// The feature has no switch yet: this PR adds the runtime's parts, and nothing
// starts them. Until the session and its config arrive, "off" is held here:
// no module of the daemon reaches the loader, the host or the plugin.
describe("the OpenCode runtime is not wired into Tomo", () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((file) => file.endsWith(".ts")).map((file) => join(SRC, file));

  it("is imported by nothing under src/ outside its own folder, install.ts aside", () => {
    const importers = files
      .filter((file) => !relative(SRC, file).startsWith(join("runtime", "opencode")))
      .filter((file) => /(?:from\s+|import\s*\(\s*|import\s+)["'][^"']*\bopencode\/(?!install\.js)/.test(readFileSync(file, "utf-8")));
    expect(importers.map((file) => relative(SRC, file))).toEqual([]);
  });

  it("would see each way a module can be imported: named, for its side effects, or on demand", () => {
    const reaches = (line: string) => /(?:from\s+|import\s*\(\s*|import\s+)["'][^"']*\bopencode\/(?!install\.js)/.test(line);
    expect(reaches('import { loadOpencode } from "./runtime/opencode/index.js";')).toBe(true);
    expect(reaches('import "./runtime/opencode/index.js";')).toBe(true);
    expect(reaches('const mod = await import("../runtime/opencode/load.js");')).toBe(true);
    expect(reaches('import { installOpencodeRuntime } from "../runtime/opencode/install.js";')).toBe(false);
  });

  it("names the package in no import under src/", () => {
    const naming = files.filter((file) => /(?:from\s+|import\s*\(\s*|import\s+)["']@opencode\//.test(readFileSync(file, "utf-8")));
    expect(naming.map((file) => relative(SRC, file))).toEqual([]);
  });
});
