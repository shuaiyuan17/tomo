import { beforeEach, describe, expect, it, vi } from "vitest";

/** What the menu showed and said, in order, each prompt's checks run on sample input, and each config saved. */
const transcript: unknown[] = [];
const answers: unknown[] = [];
const CANCEL = Symbol("cancel");
let config: Record<string, unknown> = {};

const SAMPLES = ["", "  ", "1", "2", "3", "9", "x", " sk-new "];
function answer(kind: string, opts: { validate?: (v: string) => string | undefined }): unknown {
  const checks = opts.validate ? Object.fromEntries(SAMPLES.map((v) => [v, opts.validate!(v) ?? null])) : undefined;
  transcript.push([kind, opts, ...(checks ? [checks] : [])]);
  if (answers.length === 0) throw new Error(`no answer left for ${kind}`);
  return answers.shift();
}

vi.mock("@clack/prompts", () => ({
  select: vi.fn(async (opts: never) => answer("select", opts)),
  password: vi.fn(async (opts: never) => answer("password", opts)),
  text: vi.fn(async (opts: never) => answer("text", opts)),
  isCancel: (value: unknown) => value === CANCEL,
  log: {
    info: (text: string) => transcript.push(["info", text]),
    success: (text: string) => transcript.push(["success", text]),
    warn: (text: string) => transcript.push(["warn", text]),
  },
}));
vi.mock("../src/cli/config/shared.js", () => ({
  SDK_SESSIONS_DIR: "/tomo-history",
  loadConfig: () => config,
  saveConfig: (cfg: Record<string, unknown>) => transcript.push(["save", JSON.parse(JSON.stringify(cfg))]),
}));
vi.mock("../src/cli/config/profile-history.js", () => ({
  prepareProfileHistory: vi.fn(async (profiles: unknown, dir: string) => { transcript.push(["prepareProfileHistory", profiles, dir]); }),
}));

const { configAnthropicAuth } = await import("../src/cli/config/auth.js");

beforeEach(() => { transcript.length = 0; answers.length = 0; vi.unstubAllEnvs(); });

async function run(start: Record<string, unknown>, script: unknown[], env: string | undefined = ""): Promise<unknown[]> {
  vi.stubEnv("ANTHROPIC_API_KEY", env);
  transcript.length = 0;
  config = start;
  answers.push(...script);
  await configAnthropicAuth();
  expect(answers).toEqual([]);
  return transcript;
}

describe("tomo config → Anthropic auth, as before", () => {
  it("cancelled or back: nothing saved, for each source shown", async () => {
    expect(await run({}, [CANCEL])).toMatchSnapshot();
    expect(await run({ auth: { method: "api-key", apiKey: "sk-old" } }, ["back"], "")).toMatchSnapshot();
    expect(await run({ auth: { method: "api-key" } }, ["back"], "sk-env")).toMatchSnapshot();
  });

  it("subscription, with and without a key in the environment", async () => {
    expect(await run({ auth: { method: "api-key", apiKey: "sk-old" } }, ["subscription"])).toMatchSnapshot();
    expect(await run({}, ["subscription"], "sk-env")).toMatchSnapshot();
  });

  it("an API key: required with none stored, kept when blank, cancelled", async () => {
    expect(await run({}, ["api-key", " sk-new "])).toMatchSnapshot();
    expect(await run({ auth: { method: "api-key", apiKey: "sk-old" } }, ["api-key", ""])).toMatchSnapshot();
    expect(await run({}, ["api-key", CANCEL])).toMatchSnapshot();
  });

  it("several subscriptions: saved, cancelled at the count or a folder, refused for a shared folder, warned for the environment", async () => {
    expect(await run({ experimental: { other: true } }, ["profiles", "2", "/accounts/.a", "/accounts/.b"])).toMatchSnapshot();
    expect(await run({ auth: { method: "subscription", profiles: [{ name: "work", configDir: "/accounts/.w" }, { name: "home", configDir: "/accounts/.h" }] } },
      ["profiles", "3", "/accounts/.w", "/accounts/.h", "/accounts/.c"], "sk-env")).toMatchSnapshot();
    expect(await run({}, ["profiles", CANCEL])).toMatchSnapshot();
    expect(await run({}, ["profiles", "2", "/accounts/.a", CANCEL])).toMatchSnapshot();
    expect(await run({}, ["profiles", "2", "/accounts/.same", "/accounts/.same"])).toMatchSnapshot();
  });
});
