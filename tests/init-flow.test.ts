// `tomo init` run whole, with its real action: what it asks, what config.json holds
// afterwards, and what it says. The prompts are scripted; the OpenCode host, the Claude
// login check and the running-daemon check are stand-ins.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANCEL, scriptedPrompts, type ScriptedAnswers } from "./helpers/scripted-prompts.js";

const w = vi.hoisted(() => ({
  prompts: undefined as unknown as { port: Record<string, unknown>; logs: string[]; asked: string[]; remaining: Record<string, unknown[]> },
  pid: null as number | null,
  claude: "none" as "none" | "ok" | "offline",
  browserLogin: false,
  keys: [] as string[],
}));

vi.mock("@clack/prompts", () => {
  const ask = (kind: string) => (opts: unknown) => (w.prompts.port[kind] as (o: unknown) => unknown)(opts);
  const say = (level: string) => (message: string) => { w.prompts.logs.push(`${level}: ${message}`); };
  return {
    text: ask("text"), password: ask("password"), confirm: ask("confirm"), select: ask("select"), multiselect: ask("multiselect"),
    isCancel: (value: unknown) => (w.prompts.port.isCancel as (v: unknown) => boolean)(value),
    note: say("note"), intro: say("intro"), outro: say("outro"), cancel: say("cancel"),
    log: { info: say("info"), warn: say("warn"), success: say("success"), error: say("error"), step: say("step"), message: say("message") },
    spinner: () => ({ start: () => {}, stop: say("spinner") }),
  };
});
vi.mock("../src/cli/banner.js", () => ({ printBanner: () => {} }));
vi.mock("../src/cli/service.js", async (original) => ({ ...await original<object>(), isMacOS: () => false, isAutostartEnabled: () => false }));
vi.mock("../src/cli/status-info.js", async (original) => ({ ...await original<object>(), getRunningPid: () => w.pid }));
vi.mock("../src/cli/init-setup.js", async (original) => {
  const real = await original<typeof import("../src/cli/init-setup.js")>();
  return {
    ...real,
    checkClaudeRuntime: (deps: object) => real.checkClaudeRuntime({
      ...deps, env: {}, resolveExecutable: () => "claude", version: async () => "2.0.0",
      verifyLogin: async () => { if (w.claude !== "ok") throw new Error(w.claude === "offline" ? "fetch failed" : "Not logged in"); },
    }),
    runInteractiveClaudeLogin: () => w.browserLogin,
  };
});
vi.mock("../src/runtime/opencode/install.js", async (original) => ({ ...await original<object>(), opencodeRuntimeStatus: () => ({ state: "installed" }) }));
vi.mock("../src/runtime/opencode/index.js", async (original) => ({
  ...await original<object>(),
  hasGoogleKey: async () => w.keys.length > 0,
  openLoginHost: async () => ({
    directory: "/login",
    host: {
      integration: { connect: { key: async ({ key }: { key: string }) => { w.keys.push(key); } } },
      model: { list: async () => ({ data: ["gemini-pro-latest", "gemini-flash-latest"].map((id) => ({ providerID: "google", id })) }) },
      close: async () => {},
    },
  }),
}));

import { initCommand } from "../src/cli/init.js";
import { ownerSessionKey } from "../src/owner.js";
import { defaultRuntimePaths } from "../src/runtime-paths.js";

const { configPath, tomoHome } = defaultRuntimePaths;
const FLASH = "google/gemini-flash-latest";
const PRO = "google/gemini-pro-latest";
const KEY = "fake-gemini-key-for-tests";
const OWNER = ownerSessionKey({ name: "alex" });

type Config = Record<string, unknown>;
const config = (): Config => JSON.parse(readFileSync(configPath, "utf-8")) as Config;
const said = (): string => w.prompts.logs.join("\n");

class Exit extends Error {
  constructor(readonly code: unknown) { super(`exit ${String(code)}`); }
}

/** One run of `tomo init`; the exit code when it stopped early, undefined when it ran to the end. Every answer must be used. */
async function init(answers: ScriptedAnswers, args: string[] = []): Promise<unknown> {
  w.prompts = scriptedPrompts(answers) as unknown as typeof w.prompts;
  // commander keeps an option from the run before.
  initCommand.setOptionValue("force", false);
  let code: unknown;
  await initCommand.parseAsync(args, { from: "user" }).catch((err: unknown) => {
    if (!(err instanceof Exit)) throw err;
    code = err.code;
  });
  expect(Object.values(w.prompts.remaining).flat(), "answers never asked for").toEqual([]);
  return code;
}

/** An install as an earlier init left it, private chat on `model`. */
function installed(extra: Config = {}, model: string | null = FLASH): Config {
  const existing: Config = {
    owner: { name: "alex", displayName: "Alex", telegram: [], imessage: [] },
    channels: {}, model: "sonnet",
    runtimes: { opencode: { enabled: true, models: [FLASH] } },
    ...(model ? { sessionModelOverrides: { [OWNER]: model } } : {}),
    ...extra,
  };
  writeFileSync(configPath, JSON.stringify(existing));
  return existing;
}

/** The answers after the provider part of a first run: name, tone, web only, city. */
const REST = { text: ["Tomo", "Alex", ""], multiselect: [["web"]] };

beforeEach(() => {
  rmSync(tomoHome, { recursive: true, force: true });
  mkdirSync(tomoHome, { recursive: true });
  Object.assign(w, { pid: null, claude: "none", browserLogin: false, keys: [] });
  vi.spyOn(process, "exit").mockImplementation((code) => { throw new Exit(code); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe("a first install with a Gemini key", () => {
  it("without Claude: the private chat and its tasks run on the chosen model, and it says what is left", async () => {
    expect(await init({ ...REST, confirm: [true], select: ["google", FLASH, "chill"], password: [KEY] })).toBeUndefined();
    expect(config()).toMatchObject({
      owner: { name: "alex" },
      runtimes: { opencode: { enabled: true, models: [FLASH] } },
      sessionModelOverrides: { [OWNER]: FLASH },
      subsessions: { defaultModel: FLASH },
    });
    expect(w.keys).toEqual([KEY]);
    expect(said()).toContain(`Your private chat and its tasks run on ${FLASH}`);
    for (const off of ["Group chats", "Spaces", "nightly memory check", "Daily and weekly"]) expect(said()).toContain(off);
    expect(said()).toContain("runtimes.opencode.groups");
    expect(said() + readFileSync(configPath, "utf-8")).not.toContain(KEY);
  });

  it("with a Claude login: tasks stay on Claude", async () => {
    w.claude = "ok";
    expect(await init({ ...REST, confirm: [true], select: ["google", FLASH, "chill"], password: [KEY] })).toBeUndefined();
    expect(config()).toMatchObject({ sessionModelOverrides: { [OWNER]: FLASH } });
    expect(config().subsessions).toBeUndefined();
    expect(said()).toContain("Tasks run on your Claude login");
    expect(said()).not.toContain("do not work yet");
  });

  it.each([
    ["at the provider", { confirm: [true], select: [CANCEL] }],
    ["at the key", { confirm: [true], select: ["google"], password: [CANCEL] }],
    ["at the model", { confirm: [true], select: ["google", CANCEL], password: [KEY] }],
    ["at the name", { confirm: [true], select: ["google", FLASH], password: [KEY], text: [CANCEL] }],
    ["at the channels", { confirm: [true], select: ["google", FLASH, "chill"], password: [KEY], text: ["Tomo", "Alex"], multiselect: [CANCEL] }],
  ] as Array<[string, ScriptedAnswers]>)("cancelled %s: no config is written", async (_where, answers) => {
    expect(await init(answers)).toBe(0);
    expect(existsSync(configPath)).toBe(false);
  });
});

describe("init again on an existing install", () => {
  it("keeping the provider changes nothing in the config", async () => {
    const before = installed();
    expect(await init({ select: ["keep"] })).toBeUndefined();
    expect(config()).toEqual(before);
  });

  it("another Gemini model moves the private chat, and leaves a task model already set", async () => {
    installed({ subsessions: { defaultModel: "sonnet", maxOpen: 9 }, city: "Oslo" });
    w.keys = ["saved"];
    expect(await init({ select: ["google", PRO], confirm: [true] })).toBeUndefined();
    expect(config()).toMatchObject({
      sessionModelOverrides: { [OWNER]: PRO },
      runtimes: { opencode: { models: [FLASH, PRO] } },
      subsessions: { defaultModel: "sonnet", maxOpen: 9 },
      city: "Oslo",
    });
    expect(said()).toContain("Tasks run on sonnet, as your config says");
  });

  it("--force with Gemini sets the models over a kept config", async () => {
    installed({ subsessions: { maxOpen: 9 }, city: "Oslo" }, null);
    expect(await init({ ...REST, select: ["google", FLASH, "chill"], password: [KEY] }, ["--force"])).toBeUndefined();
    expect(config()).toMatchObject({ sessionModelOverrides: { [OWNER]: FLASH }, subsessions: { defaultModel: FLASH, maxOpen: 9 }, city: "Oslo" });
  });

  it("back to Claude with a login: the Gemini selection goes, and the tasks with it when asked to", async () => {
    installed({ subsessions: { defaultModel: FLASH, maxOpen: 9 } });
    w.claude = "ok";
    expect(await init({ select: ["claude"], confirm: [true] })).toBeUndefined();
    expect(config()).toMatchObject({ sessionModelOverrides: {}, subsessions: { maxOpen: 9 } });
    expect(config().subsessions).not.toHaveProperty("defaultModel");
  });

  it("back to Claude: tasks stay where they are when the answer is no", async () => {
    installed({ subsessions: { defaultModel: FLASH } });
    w.claude = "ok";
    expect(await init({ select: ["claude"], confirm: [false] })).toBeUndefined();
    expect(config()).toMatchObject({ sessionModelOverrides: {}, subsessions: { defaultModel: FLASH } });
  });

  it.each([
    ["a pasted API key", { select: ["claude", "api-key"], password: ["fake-anthropic-key"] }, false],
    ["a browser login", { select: ["claude", "browser"] }, true],
  ] as Array<[string, ScriptedAnswers, boolean]>)("back to Claude with %s: switched", async (_how, answers, login) => {
    installed();
    w.browserLogin = login;
    expect(await init(answers)).toBeUndefined();
    expect(config().sessionModelOverrides).toEqual({});
  });

  it.each([
    ["skipping the login", "none", ["claude", "skip"]],
    ["a browser login that failed", "none", ["claude", "browser"]],
    ["a login that could not be checked", "offline", ["claude"]],
  ] as const)("back to Claude, %s: the working Gemini chat is kept and said so", async (_how, claude, select) => {
    const before = installed({ subsessions: { defaultModel: FLASH } });
    w.claude = claude;
    expect(await init({ select: [...select] })).toBeUndefined();
    expect(config()).toEqual(before);
    expect(said()).toContain(`stays on ${FLASH}`);
  });

  it("back to Claude, cancelled at the login: nothing changes", async () => {
    const before = installed();
    expect(await init({ select: ["claude", CANCEL] })).toBe(0);
    expect(config()).toEqual(before);
  });
});

describe("while Tomo is running", () => {
  beforeEach(() => { w.pid = 4242; });

  it.each(["claude", "google", "openai"])("a change of provider to %s is refused until it is stopped", async (provider) => {
    const before = installed();
    w.claude = "ok";
    expect(await init({ select: [provider] })).toBe(1);
    expect(said()).toContain("tomo stop");
    expect(config()).toEqual(before);
  });

  it("a new Claude key on a Claude install is saved, with the restart it needs", async () => {
    installed({}, null);
    expect(await init({ select: ["claude", "api-key"], password: ["fake-anthropic-key"] })).toBeUndefined();
    expect(config()).toMatchObject({ auth: { method: "api-key", apiKey: "fake-anthropic-key" } });
    expect(said()).toContain("tomo restart");
  });
});
