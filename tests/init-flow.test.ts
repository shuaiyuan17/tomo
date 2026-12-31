// `tomo init` run whole, with its real action: what it asks, what config.json holds
// afterwards, and what it says. The prompts are scripted; the OpenCode host, the Claude
// login check and the running-daemon check are stand-ins.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANCEL, scriptedPrompts, type ScriptedAnswers } from "./helpers/scripted-prompts.js";

const w = vi.hoisted(() => ({
  prompts: undefined as unknown as { port: Record<string, unknown>; logs: string[]; asked: string[]; remaining: Record<string, unknown[]> },
  pid: null as number | null,
  /** The login check's failure; null when the login works. */
  claude: "Not logged in" as string | null,
  /** Whether Tomo's Claude Code program runs at all. */
  claudeRuns: true,
  /** Whether that program is one Tomo downloads, and is there. */
  download: undefined as "missing" | "in-place" | undefined,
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
      ...deps, env: {}, resolveExecutable: () => "claude", version: async () => { if (!w.claudeRuns) throw new Error("spawn claude ENOENT"); return "2.0.0"; },
      verifyLogin: async () => { if (w.claude !== null) throw Object.assign(new Error(w.claude), { timedOut: w.claude === "timed out" }); },
    }),
    runInteractiveClaudeLogin: () => w.browserLogin,
  };
});
vi.mock("../src/agent/claude-login.js", async (original) => ({ ...await original<object>(), claudeMissing: () => w.download === "missing", claudeDownloadState: () => w.download }));
vi.mock("../src/agent/claude-install.js", async (original) => ({ ...await original<object>(), installClaude: async () => { throw new Error("the disk is full"); } }));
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
  Object.assign(w, { pid: null, claude: "Not logged in", claudeRuns: true, download: undefined, browserLogin: false, keys: [] });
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
    expect(said()).toContain(`setup sets tasks to ${FLASH} too`);
    expect(said()).toContain(`Your private chat and its tasks run on ${FLASH}`);
    for (const off of ["Group chats", "Spaces", "nightly memory check", "Daily and weekly"]) expect(said()).toContain(off);
    expect(said()).toContain("runtimes.opencode.groups");
    expect(said() + readFileSync(configPath, "utf-8")).not.toContain(KEY);
  });

  it("with a Claude login: tasks stay on Claude", async () => {
    w.claude = null;
    expect(await init({ ...REST, confirm: [true], select: ["google", FLASH, "chill"], password: [KEY] })).toBeUndefined();
    expect(config()).toMatchObject({ sessionModelOverrides: { [OWNER]: FLASH } });
    expect(config().subsessions).toBeUndefined();
    expect(said()).toContain("Tasks run on your Claude login");
    expect(said()).not.toContain("do not work yet");
  });

  it.each([
    ["a used-up limit", "You've hit your 5-hour limit · resets 9pm", "over a usage limit"],
    ["an overload", "API Error: 529 Overloaded.", "overloaded"],
    ["no network", "getaddrinfo ENOTFOUND api.anthropic.com", "unreachable"],
    ["a check that timed out", "timed out", "timed out"],
    ["an expired token", "Failed to authenticate. API Error: 401 OAuth token has expired", "OAuth token has expired"],
    ["words it does not know", "Something new", "Something new"],
  ])("with %s in the way of the login check: tasks stay on Claude, and it says so", async (_what, failure, words) => {
    w.claude = failure;
    expect(await init({ ...REST, confirm: [true], select: ["google", FLASH, "chill"], password: [KEY] })).toBeUndefined();
    expect(config()).toMatchObject({ sessionModelOverrides: { [OWNER]: FLASH } });
    expect(config().subsessions).toBeUndefined();
    expect(said()).toContain("Setup leaves tasks on Claude");
    expect(said()).toContain(words);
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
  it("stops when Tomo's Claude Code program does not run, and says how to get it back", async () => {
    installed();
    w.claudeRuns = false;
    expect(await init({ select: ["claude"] })).toBe(1);
    expect(said()).toContain("error: Tomo's bundled Claude Code binary did not run. Reinstall with `npm install -g tomo-ai`, or point TOMO_CLAUDE_PATH at a Claude Code binary.");
  });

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
    expect(said()).toContain("Tasks are set to sonnet (subsessions.defaultModel in config.json), which needs Claude");
  });

  it.each([[true, PRO], [false, FLASH]])("another Gemini model asks whether tasks on the earlier one follow (%s)", async (follow, tasks) => {
    installed({ subsessions: { defaultModel: FLASH, maxOpen: 9 } });
    w.keys = ["saved"];
    expect(await init({ select: ["google", PRO], confirm: [true, follow] })).toBeUndefined();
    expect(w.prompts.asked).toContain(`confirm: Tasks run on ${FLASH}. Run them on ${PRO} too?`);
    expect(config()).toMatchObject({ sessionModelOverrides: { [OWNER]: PRO }, subsessions: { defaultModel: tasks, maxOpen: 9 } });
    expect(said()).toContain(follow ? `and its tasks run on ${PRO}` : `Tasks are set to ${FLASH}`);
  });

  it("tasks follow also when the private chat had left their model with /model", async () => {
    installed({ subsessions: { defaultModel: FLASH } }, null);
    w.keys = ["saved"];
    expect(await init({ select: ["google", PRO], confirm: [true, true] })).toBeUndefined();
    expect(config()).toMatchObject({ subsessions: { defaultModel: PRO } });
  });

  it("cancelled at the question about tasks: nothing changes", async () => {
    const before = installed({ subsessions: { defaultModel: FLASH } });
    w.keys = ["saved"];
    expect(await init({ select: ["google", PRO], confirm: [true, CANCEL] })).toBe(0);
    expect(config()).toEqual(before);
  });

  it("--force with Gemini sets the models over a kept config", async () => {
    installed({ subsessions: { maxOpen: 9 }, city: "Oslo" }, null);
    expect(await init({ ...REST, select: ["google", FLASH, "chill"], password: [KEY] }, ["--force"])).toBeUndefined();
    expect(config()).toMatchObject({ sessionModelOverrides: { [OWNER]: FLASH }, subsessions: { defaultModel: FLASH, maxOpen: 9 }, city: "Oslo" });
  });

  it("back to Claude with a login: the Gemini selection goes, and the tasks with it when asked to", async () => {
    installed({ subsessions: { defaultModel: FLASH, maxOpen: 9 } });
    w.claude = null;
    expect(await init({ select: ["claude"], confirm: [true] })).toBeUndefined();
    expect(config()).toMatchObject({ sessionModelOverrides: {}, subsessions: { maxOpen: 9 } });
    expect(config().subsessions).not.toHaveProperty("defaultModel");
  });

  it("back to Claude: tasks stay where they are when the answer is no", async () => {
    installed({ subsessions: { defaultModel: FLASH } });
    w.claude = null;
    expect(await init({ select: ["claude"], confirm: [false] })).toBeUndefined();
    expect(config()).toMatchObject({ sessionModelOverrides: {}, subsessions: { defaultModel: FLASH } });
  });

  it("back to Claude when /model has already moved the private chat: still asks about tasks, and leaves the chat's model", async () => {
    installed({ sessionModelOverrides: { [OWNER]: "opus" }, subsessions: { defaultModel: FLASH, maxOpen: 9 } });
    w.claude = null;
    expect(await init({ select: ["claude"], confirm: [true] })).toBeUndefined();
    expect(config()).toMatchObject({ sessionModelOverrides: { [OWNER]: "opus" } });
    expect(config().subsessions).toEqual({ maxOpen: 9 });
  });

  it("back to Claude with accounts in auth.profiles that are not logged in: says how to sign in to one, and keeps the chat", async () => {
    const before = installed({ auth: { method: "subscription", profiles: [{ name: "one", configDir: "/profiles/one" }, { name: "two", configDir: "/profiles/two" }] } });
    expect(await init({ select: ["claude"] })).toBeUndefined();
    expect(config()).toEqual(before);
    expect(said()).toContain("tomo login --profile <name>");
    expect(said()).toContain(`stays on ${FLASH}`);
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
    ["skipping the login", "Not logged in", ["claude", "skip"]],
    ["a browser login that failed", "Not logged in", ["claude", "browser"]],
    ["a login that could not be checked", "fetch failed", ["claude"]],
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

  it("moving only tasks back to Claude is refused until it is stopped", async () => {
    const before = installed({ subsessions: { defaultModel: FLASH } }, null);
    w.claude = null;
    expect(await init({ select: ["claude"] })).toBe(1);
    expect(config()).toEqual(before);
  });

  it.each(["claude", "google", "openai"])("a change of provider to %s is refused until it is stopped", async (provider) => {
    const before = installed();
    w.claude = null;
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

describe("a Claude Code that Tomo downloads", () => {
  it.each([
    ["missing", "Claude Code could not be downloaded: the disk is full. Run `tomo init` to try again."],
    ["in-place", "The Claude Code that Tomo downloaded did not run. Delete ~/.tomo/data/claude, then run `tomo init` to download it again."],
  ] as const)("%s: says what fixes it, and stops", async (download, advice) => {
    installed();
    Object.assign(w, { claudeRuns: false, download });
    expect(await init({ select: ["claude"] })).toBe(1);
    expect(said()).toContain(`error: ${advice}`);
  });
});
