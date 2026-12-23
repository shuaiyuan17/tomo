import { beforeEach, describe, expect, it, vi } from "vitest";

/** What the menu was shown and said, in order, and each config it saved. */
const transcript: unknown[] = [];
const answers: unknown[] = [];
const CANCEL = Symbol("cancel");
let config: Record<string, unknown> = {};
let enableResult = true;

function answer(kind: string, opts: unknown): unknown {
  transcript.push([kind, opts]);
  if (answers.length === 0) throw new Error(`no answer left for ${kind}`);
  return answers.shift();
}

vi.mock("@clack/prompts", () => ({
  select: vi.fn(async (opts: unknown) => answer("select", opts)),
  password: vi.fn(async (opts: unknown) => answer("password", opts)),
  text: vi.fn(async (opts: unknown) => answer("text", opts)),
  isCancel: (value: unknown) => value === CANCEL,
  log: {
    info: (text: string) => transcript.push(["info", text]),
    success: (text: string) => transcript.push(["success", text]),
    warn: (text: string) => transcript.push(["warn", text]),
  },
}));
vi.mock("../src/cli/config/shared.js", () => ({
  loadConfig: () => config,
  saveConfig: (cfg: Record<string, unknown>) => transcript.push(["save", JSON.parse(JSON.stringify(cfg))]),
}));
vi.mock("../src/cli/config/owner-setup.js", async (importActual) => ({
  ...(await importActual<typeof import("../src/cli/config/owner-setup.js")>()),
  enableImessageWithOwner: vi.fn(async (cfg: Record<string, unknown>) => {
    transcript.push(["enableImessageWithOwner"]);
    if (enableResult) {
      const channels = (cfg.channels ?? {}) as Record<string, Record<string, unknown>>;
      channels.imessage = { ...channels.imessage, provider: "imsg" };
      cfg.channels = channels;
    }
    return enableResult;
  }),
}));

const { configChannels } = await import("../src/cli/config/channels.js");

beforeEach(() => { transcript.length = 0; answers.length = 0; enableResult = true; });

async function run(start: Record<string, unknown>, script: unknown[]): Promise<unknown[]> {
  config = start;
  answers.push(...script);
  await configChannels();
  expect(answers).toEqual([]);
  return transcript;
}

describe("tomo config → Channels, as before", () => {
  it("Telegram: a blank token with none set, a token, a blank one kept, a cancelled menu, a group added", async () => {
    expect(await run({}, [
      "telegram", "token", "",
      "telegram", "token", "  123:abc  ",
      "telegram", "token", "",
      "telegram", "token", CANCEL,
      "telegram", CANCEL,
      "telegram", "back",
      "telegram", "allowlist", "add", "-1001", "back",
      "back",
    ])).toMatchSnapshot();
  });

  it("iMessage: enabled (and once not), the owner asked for, the imsg path set and cleared, then disabled", async () => {
    enableResult = false;
    await run({}, ["imessage", "toggle", "back"]);
    const refused = [...transcript];
    transcript.length = 0;
    enableResult = true;
    expect(refused).toMatchSnapshot("enable refused");
    expect(await run({ channels: { telegram: { token: "t", allowlist: ["-1", "42"] } } }, [
      "imessage", "toggle",
      "imessage", "owner",
      "imessage", "imsg", " /opt/imsg ",
      "imessage", "imsg", CANCEL,
      "imessage", "imsg", "",
      "imessage", CANCEL,
      "imessage", "allowlist", "back",
      "imessage", "toggle",
      CANCEL,
    ])).toMatchSnapshot("menu");
  });

  it("iMessage: no owner choice once the owner has a handle", async () => {
    await run({ owner: { name: "o", imessage: ["o@example.com"] }, channels: { imessage: { provider: "imsg", allowlist: ["any;+;chat1", "o@example.com"], cliPath: "/x/imsg" } } }, ["imessage", "back", "back"]);
    expect(transcript).toMatchSnapshot();
  });
});
