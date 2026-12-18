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

// "Off" is held by `runtimes.opencode.enabled` (tests/opencode-owner-session.test.ts:
// with the switch off the runtime's module is never loaded). What is held here
// is how the daemon reaches it at all: by type, or through the one dynamic
// import of agent/opencode-wiring.ts, so starting Tomo never loads the
// runtime's modules (`tomo login openai`, run by hand, is the one other
// dynamic importer).
describe("the OpenCode runtime is loaded on demand only", () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((file) => file.endsWith(".ts")).map((file) => join(SRC, file));
  const outside = files.filter((file) => !relative(SRC, file).startsWith(join("runtime", "opencode")));
  const TARGET = String.raw`["'][^"']*\bopencode\/(?!install\.js)`;

  // `import type { … } from` is erased; a named import, one for its side effects and a re-export are not.
  const statics = new RegExp(String.raw`^\s*(?:import(?!\s+type\b)|export)\b(?:[^;]*?\bfrom)?\s*${TARGET}`, "m");
  const dynamic = new RegExp(String.raw`(?<!typeof\s)\bimport\s*\(\s*${TARGET}`);

  it("has no static value import under src/ outside its own folder, install.ts aside", () => {
    expect(outside.filter((file) => statics.test(readFileSync(file, "utf-8"))).map((file) => relative(SRC, file))).toEqual([]);
  });

  // `login.ts` (the Claude login) imports the sign-in command, and every
  // `tomo` invocation imports that. So the command may name the runtime's
  // types and load it when it runs, and nothing else: a plain `import { x }
  // from` there would load the runtime's modules on every `tomo status`.
  it("the sign-in command reaches it only by `import type` and by `await import(` inside its action", () => {
    const source = readFileSync(join(SRC, "cli", "login-openai.ts"), "utf-8");
    const lazy = (text: string) => text.split("\n")
      .filter((line) => /["'][^"']*\bopencode\/[^"']*["']/.test(line) && !/^\s*(?:\/\/|\*|\/\*)/.test(line))
      .filter((line) => !/^import type \{[^}]*\} from ["'][^"']+["'];$/.test(line) && !/^\s*const [\w{}, ]+ = await import\(["'][^"']+["']\);$/.test(line));
    expect(lazy(source)).toEqual([]);
    // What it would catch: a value import, a mixed one, a side-effect one, a re-export.
    for (const line of [
      'import { withoutSecrets } from "../runtime/opencode/index.js";',
      'import { type LoginHost, withoutSecrets } from "../runtime/opencode/index.js";',
      'import "../runtime/opencode/index.js";',
      'import * as opencode from "../runtime/opencode/index.js";',
      'export { withoutSecrets } from "../runtime/opencode/index.js";',
      'import opencode from "../runtime/opencode/install.js";',
    ]) expect(lazy(line), line).toEqual([line]);
    expect(lazy('import type { LoginHost } from "../runtime/opencode/index.js";\n    const opencode = await import("../runtime/opencode/index.js");')).toEqual([]);
    // And it does reach it, so this test is about something.
    expect(source).toMatch(/await import\("\.\.\/runtime\/opencode\/index\.js"\)/);
  });

  // And `tomo login openai`, which the owner runs by hand, in its own process.
  // Both are listed by name, so that a third importer still fails here.
  it("is imported dynamically by agent/opencode-wiring.ts and the sign-in command alone", () => {
    expect(outside.filter((file) => dynamic.test(readFileSync(file, "utf-8"))).map((file) => relative(SRC, file)).sort()).toEqual([join("agent", "opencode-wiring.ts"), join("cli", "login-openai.ts")]);
  });

  it("has no dynamic import of a path worked out at run time under src/ outside its own folder: such a one could name the runtime", () => {
    const computed = /(?<!typeof\s)\bimport\s*\(\s*(?!["'])/;
    const code = (file: string) => readFileSync(file, "utf-8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "");
    expect(outside.filter((file) => computed.test(code(file))).map((file) => relative(SRC, file))).toEqual([]);
    expect(computed.test("const mod = await import(path);")).toBe(true);
    expect(computed.test("await import(`../runtime/${name}/index.js`);")).toBe(true);
    expect(computed.test('await import("../config.js");')).toBe(false);
    expect(computed.test('type M = typeof import("../config.js");')).toBe(false);
  });

  it("would see each way a module can be imported: named, for its side effects, re-exported, or on demand", () => {
    expect(statics.test('import { a } from "x";\nimport { loadOpencode } from "./runtime/opencode/index.js";')).toBe(true);
    expect(statics.test('import "./runtime/opencode/index.js";')).toBe(true);
    expect(statics.test('export { loadOpencode } from "./runtime/opencode/index.js";')).toBe(true);
    expect(statics.test('import type { OpencodeRuntime } from "../runtime/opencode/index.js";')).toBe(false);
    expect(statics.test('import { installOpencodeRuntime } from "../runtime/opencode/install.js";')).toBe(false);
    expect(dynamic.test('const mod = await import("../runtime/opencode/load.js");')).toBe(true);
    expect(dynamic.test('type M = typeof import("../runtime/opencode/index.js");')).toBe(false);
  });

  it("names the package in no import under src/", () => {
    const naming = files.filter((file) => /(?:from\s+|import\s*\(\s*|import\s+)["']@opencode\//.test(readFileSync(file, "utf-8")));
    expect(naming.map((file) => relative(SRC, file))).toEqual([]);
  });
});
