import { describe, expect, it } from "vitest";
import { isListedProviderModel, isProviderModelId, OPENCODE_RUNTIME_OFF, parseModelRef, type OpencodeRuntimeConfig } from "../src/runtime/model-ref.js";
import { chooseRuntime, type RuntimeChoiceInput } from "../src/runtime/select.js";
import { resolveModelName } from "../src/models.js";
import { validateTaskModel } from "../src/agent/subsessions/spawn-admission.js";

const OWNER = "dm:alex";
const GPT = "openai/gpt-6.1-sol";
const ON: OpencodeRuntimeConfig = { enabled: true, models: [GPT, "openai/gpt-6.1-sol#high"] };
const OFF: OpencodeRuntimeConfig = { enabled: false, models: [GPT] };

describe("parseModelRef", () => {
  it.each<[string, ReturnType<typeof parseModelRef>]>([
    ["openai/gpt-6.1-sol", { providerID: "openai", modelID: "gpt-6.1-sol" }],
    ["openai/gpt-6.1-sol#high", { providerID: "openai", modelID: "gpt-6.1-sol", variant: "high" }],
    ["openrouter/openai/gpt-4o-mini", { providerID: "openrouter", modelID: "openai/gpt-4o-mini" }],
    ["my_provider-2/Model:v1.5", { providerID: "my_provider-2", modelID: "Model:v1.5" }],
  ])("reads %s", (raw, ref) => {
    expect(parseModelRef(raw)).toEqual(ref);
    expect(isProviderModelId(raw)).toBe(true);
  });

  it.each([
    "", "/", "openai/", "/gpt", "openai", "claude-opus-5-5", "claude-opus-5-5[1m]", "opus",
    // Not trimmed, and no whitespace inside: it would not be the listed id.
    " openai/gpt", "openai/gpt ", "openai/gpt 5", "open ai/gpt",
    // The provider is one lower-case word starting with a letter.
    "OpenAI/gpt", "9x/model", "-x/model",
    "openai/gpt#", "openai/gpt#a#b", "openai/gpt/", "openai//gpt/", "openai/#high", "openai/gpt[1m]", "模型/x",
  ])("refuses %j", (raw) => {
    expect(parseModelRef(raw)).toBeUndefined();
    expect(isProviderModelId(raw)).toBe(false);
  });
});

describe("isListedProviderModel", () => {
  it("accepts only a listed id, as written, with the switch on", () => {
    expect(isListedProviderModel(GPT, ON)).toBe(true);
    expect(isListedProviderModel("openai/gpt-6.1-sol#high", ON)).toBe(true);
    expect(isListedProviderModel("openai/gpt-6.1-sol#low", ON)).toBe(false);
    expect(isListedProviderModel("openai/other", ON)).toBe(false);
    expect(isListedProviderModel(` ${GPT}`, ON)).toBe(false);
    // A list entry that is no provider/model id opens nothing.
    expect(isListedProviderModel("claude-opus-5-5", { enabled: true, models: ["claude-opus-5-5"] })).toBe(false);
  });

  it("accepts nothing with the switch off", () => {
    expect(isListedProviderModel(GPT, OFF)).toBe(false);
    expect(isListedProviderModel(GPT, OPENCODE_RUNTIME_OFF)).toBe(false);
    expect(OPENCODE_RUNTIME_OFF).toEqual({ enabled: false, models: [], groups: false });
  });

  it("is what the model validators take as their predicate, and they refuse without one", () => {
    const listed = (model: string) => isListedProviderModel(model, ON);
    expect(resolveModelName(GPT)).toBeNull();
    expect(resolveModelName(` ${GPT} `, listed)).toBe(GPT);
    expect(resolveModelName("openai/other", listed)).toBeNull();
    // A Claude name never reaches the predicate.
    expect(resolveModelName("opus", () => { throw new Error("asked"); })).toBe("claude-opus-5-6");
    expect(resolveModelName("claude-opus-5-5[1m]", () => { throw new Error("asked"); })).toBe("claude-opus-5-5");
    expect(validateTaskModel(GPT)).toBe(`unknown model "${GPT}"; use opus, sonnet or fable`);
    expect(validateTaskModel(GPT, listed)).toBeNull();
    expect(validateTaskModel("openai/other", listed)).toBe('unknown model "openai/other"; use opus, sonnet or fable');
    expect(validateTaskModel("openai/haiku-x", () => true)).toMatch(/^Haiku is not offered/);
  });
});

describe("chooseRuntime", () => {
  const base: RuntimeChoiceInput = { key: OWNER, model: GPT, opencode: ON, ownerKey: OWNER };
  const ownerTask = { parentKey: OWNER, groupScope: false };

  it.each<[string, Partial<RuntimeChoiceInput>]>([
    ["the owner's key with a listed model", {}],
    ["the owner's key with no model", { model: undefined }],
    ["the owner's key with a Claude model", { model: "claude-sonnet-5-5" }],
    ["a group key", { key: "telegram:-1001" }],
    ["the owner's own task", { key: "task:abc", task: ownerTask }],
    ["a group-scoped task", { key: "task:abc", task: { parentKey: OWNER, groupScope: true } }],
    ["an unlisted model", { model: "openai/other" }],
    ["junk", { model: "claude-foo/bar baz" }],
    ["no owner", { ownerKey: undefined }],
  ])("with the switch off: Claude and the model untouched, for %s", (_label, over) => {
    const input = { ...base, ...over, opencode: OFF };
    expect(chooseRuntime(input)).toEqual({ runtime: "claude", model: input.model });
    expect(chooseRuntime({ ...input, opencode: OPENCODE_RUNTIME_OFF })).toEqual({ runtime: "claude", model: input.model });
  });

  it("chooses OpenCode for the owner's key with a listed model", () => {
    expect(chooseRuntime(base)).toEqual({ runtime: "opencode", model: { providerID: "openai", modelID: "gpt-6.1-sol" } });
    expect(chooseRuntime({ ...base, model: "openai/gpt-6.1-sol#high" }))
      .toEqual({ runtime: "opencode", model: { providerID: "openai", modelID: "gpt-6.1-sol", variant: "high" } });
  });

  it("chooses OpenCode for a space that is no project", () => {
    for (const over of [{}, { project: false }]) expect(chooseRuntime({ ...base, key: "space:c1", ...over }).runtime).toBe("opencode");
  });

  it("chooses OpenCode for a task the owner's conversation started, outside a group", () => {
    expect(chooseRuntime({ ...base, key: "task:abc", task: ownerTask })).toEqual({ runtime: "opencode", model: { providerID: "openai", modelID: "gpt-6.1-sol" } });
  });

  it("chooses OpenCode for a task a groupFullAccess group started (the owner's equal), and only for one", () => {
    expect(chooseRuntime({ ...base, key: "task:abc", task: { parentKey: "telegram:-1001", groupScope: false, ownerEquivalent: true } }))
      .toEqual({ runtime: "opencode", model: { providerID: "openai", modelID: "gpt-6.1-sol" } });
    expect(chooseRuntime({ ...base, key: "task:abc", task: { parentKey: "telegram:-1001", groupScope: false } }).runtime).toBe("claude");
  });

  it.each<[string, Partial<RuntimeChoiceInput>, string]>([
    ["a group key", { key: "telegram:-1001" }, "only the owner's conversation can run on this model"],
    ["another person's dm key", { key: "dm:blake" }, "only the owner's conversation can run on this model"],
    ["a group-scoped task", { key: "task:abc", task: { parentKey: OWNER, groupScope: true } }, "the task works for a group"],
    ["a task started from a group", { key: "task:abc", task: { parentKey: "telegram:-1001", groupScope: false } }, "the task was not started from the owner's conversation"],
    ["a task key with nothing known about the task", { key: "task:abc" }, "only the owner's conversation can run on this model"],
    ["task facts on a key that is not a task", { key: "telegram:-1001", task: ownerTask }, "only the owner's conversation can run on this model"],
    ["an unlisted model", { model: "openai/other" }, '"openai/other" is not listed in runtimes.opencode.models'],
    ["a listed model's unlisted variant", { model: "openai/gpt-6.1-sol#max" }, '"openai/gpt-6.1-sol#max" is not listed in runtimes.opencode.models'],
    ["no owner", { ownerKey: undefined }, "no owner is configured"],
    ["a project", { key: "space:c1", project: true }, "a project's coordinator runs on Claude models only"],
    ["an empty list", { opencode: { enabled: true, models: [] } }, `"${GPT}" is not listed in runtimes.opencode.models`],
  ])("with the switch on: Claude on the default model, with the reason, for %s", (_label, over, refused) => {
    expect(chooseRuntime({ ...base, ...over })).toEqual({ runtime: "claude", model: undefined, refused });
  });

  describe("with runtimes.opencode.groups", () => {
    const GROUPS = { ...ON, groups: true };
    const OPENCODE = { runtime: "opencode", model: { providerID: "openai", modelID: "gpt-6.1-sol" } };

    it("on: a group's key with a listed model runs on OpenCode, and the owner's as before", () => {
      for (const key of ["telegram:-1001", OWNER]) expect(chooseRuntime({ ...base, key, opencode: GROUPS }), key).toEqual(OPENCODE);
    });

    it("off, or absent: a group's key is refused as before", () => {
      for (const opencode of [{ ...ON, groups: false }, ON]) {
        expect(chooseRuntime({ ...base, key: "telegram:-1001", opencode })).toEqual({ runtime: "claude", model: undefined, refused: "only the owner's conversation can run on this model" });
      }
    });

    it.each<[string, Partial<RuntimeChoiceInput>, string]>([
      ["another person's dm key", { key: "dm:blake" }, "only the owner's conversation can run on this model"],
      ["a group-scoped task", { key: "task:abc", task: { parentKey: OWNER, groupScope: true } }, "the task works for a group"],
      ["a task started from a group", { key: "task:abc", task: { parentKey: "telegram:-1001", groupScope: false } }, "the task was not started from the owner's conversation"],
      ["a group with no owner configured", { key: "telegram:-1001", ownerKey: undefined }, "no owner is configured"],
      ["a group on an unlisted model", { key: "telegram:-1001", model: "openai/other" }, '"openai/other" is not listed in runtimes.opencode.models'],
    ])("on: still Claude for %s", (_label, over, refused) => {
      expect(chooseRuntime({ ...base, ...over, opencode: GROUPS })).toEqual({ runtime: "claude", model: undefined, refused });
    });

    it("on, with the switch off: Claude and the model untouched", () => {
      const input = { ...base, key: "telegram:-1001", opencode: { ...OFF, groups: true } };
      expect(chooseRuntime(input)).toEqual({ runtime: "claude", model: GPT });
    });
  });

  it("with the switch on: a Claude model, or none, is Claude as before", () => {
    expect(chooseRuntime({ ...base, model: undefined })).toEqual({ runtime: "claude", model: undefined });
    expect(chooseRuntime({ ...base, model: "claude-sonnet-5-5" })).toEqual({ runtime: "claude", model: "claude-sonnet-5-5" });
    expect(chooseRuntime({ ...base, key: "telegram:-1001", model: "sonnet" })).toEqual({ runtime: "claude", model: "sonnet" });
    // Not a provider/model id (whitespace), so not this function's to judge.
    expect(chooseRuntime({ ...base, model: "openai/gpt 5" })).toEqual({ runtime: "claude", model: "openai/gpt 5" });
  });
});

describe("the model a Claude session is opened with", () => {
  const base: RuntimeChoiceInput = { key: OWNER, model: GPT, opencode: ON, ownerKey: OWNER };

  it.each([undefined, "sonnet", "claude-opus-5-5[1m]", GPT, "openai/other", "claude-foo/bar", "openai/gpt 5", ""])(
    "with the switch off is %j untouched, for any key", (model) => {
      for (const key of [OWNER, "telegram:-1001", "task:abc"]) {
        expect(chooseRuntime({ key, model, opencode: OFF, ownerKey: OWNER })).toEqual({ runtime: "claude", model });
        expect(chooseRuntime({ key, model, opencode: OPENCODE_RUNTIME_OFF, ownerKey: undefined })).toEqual({ runtime: "claude", model });
      }
    });

  it("with the switch on is never a provider/model id: the default model, with the reason", () => {
    expect(chooseRuntime({ ...base, key: "telegram:-1001" })).toEqual({ runtime: "claude", model: undefined, refused: "only the owner's conversation can run on this model" });
    expect(chooseRuntime({ ...base, model: "openai/other" })).toEqual({ runtime: "claude", model: undefined, refused: '"openai/other" is not listed in runtimes.opencode.models' });
    expect(chooseRuntime({ ...base, key: "task:abc", model: "claude-foo/bar" })).toEqual({ runtime: "claude", model: undefined, refused: '"claude-foo/bar" is not listed in runtimes.opencode.models' });
    // A task key without its task record is not the owner's key (sub-sessions stay on Claude).
    expect(chooseRuntime({ ...base, key: "task:abc" })).toEqual({ runtime: "claude", model: undefined, refused: "only the owner's conversation can run on this model" });
  });

  it("with the switch on leaves a Claude model, or none, alone", () => {
    expect(chooseRuntime({ ...base, model: "sonnet" })).toEqual({ runtime: "claude", model: "sonnet" });
    expect(chooseRuntime({ ...base, model: undefined })).toEqual({ runtime: "claude", model: undefined });
  });
});
