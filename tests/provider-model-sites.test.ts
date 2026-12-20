import { describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { configLoader } from "./helpers/config-loader.js";
import { isProviderModelId } from "../src/runtime/model-ref.js";

// What each place that judges a model name answers with the OpenCode runtime
// switched off (the default). The fixture was recorded by this test before
// `runtimes.opencode` existed, and is compared whole: with the switch off none
// of these answers, and none of the warning texts, may move. Regenerate (only
// when the switched-off behaviour is changed on purpose) by running this file
// once with WRITE_MODEL_SITES_FIXTURE=1.

const FIXTURE = fileURLToPath(new URL("./fixtures/provider-model-sites-main.json", import.meta.url));
const WRITE_FIXTURE = process.env.WRITE_MODEL_SITES_FIXTURE === "1";

const INPUTS = [
  // Claude aliases
  "opus", "Opus-1M", "sonnet", "haiku", "fable", " sonnet ",
  // Full Claude ids
  "claude-opus-5-5", "claude-opus-5-5[1m]", "claude-sonnet-5[1m]", "claude-opus-4-8", "claude-haiku-4-5",
  // provider/model ids
  "openai/gpt-6.1-sol", "chatgpt/gpt-5.5", "openrouter/openai/gpt-4o-mini", "openai/gpt-6.1-sol#high", " openai/gpt-6.1-sol ", "OpenAI/GPT", "claude-foo/bar",
  // Junk
  "gpt-5.5", "", "   ", "/", "openai/", "/gpt", "a b", "open ai/gpt", "9x/model", "-x", "openai/gpt 5", "x#y", "模型",
];

const prompts = vi.hoisted(() => ({ typed: "" }));
vi.mock("@clack/prompts", () => ({
  isCancel: () => false,
  select: async () => "__custom_model__",
  // The picker's own validator decides; an input it refuses is reported as such.
  text: async (opts: { validate?: (value: string) => string | undefined }) => {
    const problem = opts.validate?.(prompts.typed);
    if (problem !== undefined) throw new Error(`refused: ${problem}`);
    return prompts.typed;
  },
}));

const { load } = configLoader("tomo-model-sites-");

async function answers(runtimes?: unknown): Promise<Record<string, unknown>> {
  await load({ owner: { name: "Alex", telegram: "1" }, ...(runtimes ? { runtimes } : {}) });
  const { resolveModelName } = await import("../src/models.js");
  const { validateTaskModel } = await import("../src/agent/subsessions/spawn-admission.js");
  const { validateModelChoice } = await import("../src/agent/model-switch.js");
  const { promptForModel } = await import("../src/cli/config/model-picker.js");
  const picker: Record<string, unknown> = {};
  for (const input of INPUTS) {
    prompts.typed = input;
    picker[input] = await promptForModel("pick").catch((err: Error) => err.message);
  }
  const fromConfig: Record<string, unknown> = {};
  for (const input of INPUTS) {
    const loaded = await load({
      owner: { name: "Alex", telegram: "1" },
      model: input,
      sessionModelOverrides: { "dm:alex": input, "telegram:-1001": input, "task:abc": input },
      subsessions: { defaultModel: input },
      lcm: { forceCompactModel: input },
      ...(runtimes ? { runtimes } : {}),
    });
    fromConfig[input] = {
      model: loaded.config.model,
      sessionModelOverrides: loaded.config.sessionModelOverrides,
      subsessionsDefaultModel: loaded.config.subsessions.defaultModel,
      forceCompactModel: loaded.config.lcm.forceCompactModel,
      retiredNotice: loaded.retiredConfigNotice() ?? null,
      issues: loaded.configIssues,
    };
  }
  return {
    resolveModelName: Object.fromEntries(INPUTS.map((i) => [i, resolveModelName(i)])),
    validateModelChoice: Object.fromEntries(INPUTS.map((i) => [i, validateModelChoice(i)])),
    validateTaskModel: Object.fromEntries(INPUTS.map((i) => [i, validateTaskModel(i)])),
    modelPicker: picker,
    config: fromConfig,
  };
}

describe("provider/model sites with the OpenCode runtime off", () => {
  it("answer exactly as main did before the runtime was named", async () => {
    const now = JSON.parse(JSON.stringify(await answers())) as unknown;
    if (WRITE_FIXTURE) writeFileSync(FIXTURE, `${JSON.stringify(now, null, 1)}\n`);
    expect(now).toEqual(JSON.parse(readFileSync(FIXTURE, "utf-8")));
  }, 60_000);

  it("answer the same with the models listed but the switch off", async () => {
    // Every input that is a provider/model id is on the list: only the switch keeps them out.
    const models = INPUTS.filter(isProviderModelId);
    expect(models).toContain("openai/gpt-6.1-sol");
    const now = JSON.parse(JSON.stringify(await answers({ opencode: { enabled: false, models } }))) as unknown;
    expect(now).toEqual(JSON.parse(readFileSync(FIXTURE, "utf-8")));
  }, 60_000);
});

describe("config with the OpenCode runtime on", () => {
  const GPT = "openai/gpt-6.1-sol";
  const NOTICE = "LiteLLM gateway support was removed; these settings are ignored and model calls go directly to Anthropic";
  const on = { opencode: { enabled: true, models: [GPT] } };

  it("is off, with no model, when the file has no runtimes block", async () => {
    // `groups` too: off unless the file says so (the gate to group chats on OpenCode).
    expect((await load({})).config.runtimes).toEqual({ opencode: { enabled: false, models: [], groups: false } });
    expect((await load(undefined)).config.runtimes).toEqual({ opencode: { enabled: false, models: [], groups: false } });
    expect((await load({ runtimes: on })).config.runtimes.opencode.groups).toBe(false);
  });

  it("keeps a listed model on the owner's key and as subsessions.defaultModel, and nowhere else", async () => {
    const loaded = await load({
      owner: { name: "Alex", telegram: "1" },
      runtimes: on,
      model: GPT,
      sessionModelOverrides: { "telegram:-1001": GPT, "dm:alex": GPT, "task:abc": GPT, "dm:blake": GPT, "telegram:7": "claude-sonnet-5" },
      subsessions: { defaultModel: GPT },
      lcm: { forceCompactModel: GPT },
    });
    expect(loaded.configIssues).toEqual([]);
    expect(loaded.config.runtimes).toEqual({ opencode: { ...on.opencode, groups: false } });
    expect(loaded.config.sessionModelOverrides).toEqual({ "telegram:7": "claude-sonnet-5", "dm:alex": GPT });
    expect(loaded.config.subsessions.defaultModel).toBe(GPT);
    // The default model and the compaction model stay Claude's.
    expect(loaded.config.model).toBe("claude-opus-5-5");
    expect(loaded.config.lcm.forceCompactModel).toBe("sonnet");
    // Each one turned down is named in the retired-config warning, in its usual wording.
    expect(loaded.retiredConfigNotice()).toBe(
      `${NOTICE} (ignoring model "${GPT}" (using claude-opus-5-5), lcm.forceCompactModel "${GPT}" (using sonnet), `
      + `sessionModelOverrides.telegram:-1001 "${GPT}", sessionModelOverrides.task:abc "${GPT}", sessionModelOverrides.dm:blake "${GPT}")`,
    );
  });

  it("with groups on, keeps a listed model on a group's key too, and still nowhere else", async () => {
    const loaded = await load({
      owner: { name: "Alex", telegram: "1" },
      runtimes: { opencode: { ...on.opencode, groups: true } },
      sessionModelOverrides: { "telegram:-1001": GPT, "dm:alex": GPT, "task:abc": GPT, "dm:blake": GPT, "telegram:7": GPT },
    });
    expect(loaded.configIssues).toEqual([]);
    expect(loaded.config.runtimes.opencode.groups).toBe(true);
    expect(loaded.config.sessionModelOverrides).toEqual({ "telegram:-1001": GPT, "dm:alex": GPT });
    expect(loaded.retiredConfigNotice()).toBe(
      `${NOTICE} (ignoring sessionModelOverrides.task:abc "${GPT}", sessionModelOverrides.dm:blake "${GPT}", sessionModelOverrides.telegram:7 "${GPT}")`,
    );
  });

  it("with groups on but the switch off, keeps no listed model on a group's key", async () => {
    const loaded = await load({
      owner: { name: "Alex", telegram: "1" },
      runtimes: { opencode: { enabled: false, models: [GPT], groups: true } },
      sessionModelOverrides: { "telegram:-1001": GPT },
    });
    expect(loaded.config.sessionModelOverrides).toEqual({});
  });

  it("retires a provider/model id that is not listed, on the owner's key too", async () => {
    const loaded = await load({
      owner: { name: "Alex", telegram: "1" },
      runtimes: on,
      sessionModelOverrides: { "dm:alex": "openai/other" },
      subsessions: { defaultModel: "chatgpt/gpt-5.5" },
    });
    expect(loaded.config.sessionModelOverrides).toEqual({});
    expect(loaded.config.subsessions.defaultModel).toBeNull();
    expect(loaded.retiredConfigNotice()).toBe(`${NOTICE} (ignoring sessionModelOverrides.dm:alex "openai/other", subsessions.defaultModel "chatgpt/gpt-5.5")`);
  });

  it("keeps no override when there is no owner", async () => {
    const loaded = await load({ runtimes: on, sessionModelOverrides: { "dm:alex": GPT } });
    expect(loaded.config.owner).toBeUndefined();
    expect(loaded.config.sessionModelOverrides).toEqual({});
    expect(loaded.retiredConfigNotice()).toBe(`${NOTICE} (ignoring sessionModelOverrides.dm:alex "${GPT}")`);
  });

  it("offers no model when the list holds something that is not a provider/model id, and says so", async () => {
    const loaded = await load({
      owner: { name: "Alex", telegram: "1" },
      runtimes: { opencode: { enabled: "yes", models: [GPT, "claude-opus-5-5"] } },
      sessionModelOverrides: { "dm:alex": GPT },
    });
    expect(loaded.config.runtimes).toEqual({ opencode: { enabled: true, models: [], groups: false } });
    expect(loaded.config.sessionModelOverrides).toEqual({});
    expect(loaded.configIssues).toHaveLength(1);
    expect(loaded.configIssues[0]).toMatch(/^runtimes\.opencode\.models: .*expected provider\/model ids/);
    expect(() => loaded.assertConfigValid()).toThrow(/runtimes\.opencode\.models/);
  });

  it.each<[string, unknown, RegExp]>([
    ["a runtimes value that is not a block", 5, /^runtimes: /],
    ["an opencode value that is not a block", { opencode: "on" }, /^runtimes\.opencode: /],
    ["a switch that is not a boolean", { opencode: { enabled: "maybe", models: [GPT] } }, /^runtimes\.opencode\.enabled: /],
  ])("stays off for %s", async (_label, runtimes, issue) => {
    const loaded = await load({ owner: { name: "Alex", telegram: "1" }, runtimes, sessionModelOverrides: { "dm:alex": GPT } });
    expect(loaded.config.runtimes.opencode.enabled).toBe(false);
    expect(loaded.config.sessionModelOverrides).toEqual({});
    expect(loaded.configIssues).toHaveLength(1);
    expect(loaded.configIssues[0]).toMatch(issue);
  });
});
