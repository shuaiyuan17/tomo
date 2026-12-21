import { describe, expect, it } from "vitest";
import { canonicalModelId, DEFAULT_MODEL, MODEL_ALIASES, PICKER_MODELS, modelLabel, normalizeModelId, resolveModelName, sameModel } from "../src/models.js";

// Model names: the aliases and pickers (src/models.ts).

describe("model resolution", () => {
  it("maps short names to full model IDs, with no [1m] tag", () => {
    // All natively 1M (the SDK's registry: native_1m), so no alias carries the tag.
    expect(MODEL_ALIASES["opus"]).toBe("claude-opus-5-6");
    expect(MODEL_ALIASES["opus-1m"]).toBe("claude-opus-5-6");
    expect(MODEL_ALIASES["sonnet"]).toBe("claude-sonnet-5-6");
    expect(MODEL_ALIASES["sonnet-1m"]).toBe("claude-sonnet-5-6");
    expect(MODEL_ALIASES["haiku"]).toBe("claude-haiku-5-5");
    expect(MODEL_ALIASES["fable"]).toBe("claude-fable-5-2");
    expect(DEFAULT_MODEL).toBe("claude-opus-5-6");
    expect(Object.values(MODEL_ALIASES).some((id) => id.includes("["))).toBe(false);
  });

  it("resolves fable to Fable 5.2", () => {
    expect(resolveModelName("fable")).toBe("claude-fable-5-2");
    expect(resolveModelName("FABLE")).toBe("claude-fable-5-2");
  });

  it("does not have unknown model keys", () => {
    expect(Object.keys(MODEL_ALIASES)).toEqual(["opus", "opus-1m", "sonnet", "sonnet-1m", "haiku", "fable"]);
  });

  it("pickers offer Opus and Sonnet 5.6, Haiku 5.5 and Fable 5.2, untagged, default first", () => {
    expect(PICKER_MODELS.map((m) => m.id)).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-fable-5-2"]);
    expect(PICKER_MODELS.some((m) => /-4-|claude-(opus|sonnet)-5(\[|$)|\[/.test(m.id))).toBe(false);
  });

  it("accepts a tagged id of a natively 1M model and returns it untagged", () => {
    expect(resolveModelName("claude-opus-5-6[1m]")).toBe("claude-opus-5-6");
    expect(resolveModelName("claude-sonnet-5-6[1m]")).toBe("claude-sonnet-5-6");
    expect(resolveModelName("claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
    expect(resolveModelName("claude-sonnet-5-5[1m]")).toBe("claude-sonnet-5-5");
    expect(resolveModelName("claude-fable-5-1[1m]")).toBe("claude-fable-5-1");
    expect(resolveModelName("claude-fable-5-2[1M]")).toBe("claude-fable-5-2");
    expect(normalizeModelId("claude-haiku-5-5[1m]")).toBe("claude-haiku-5-5");
    expect(sameModel("claude-opus-5-5[1m]", "claude-opus-5-5")).toBe(true);
    expect(sameModel("claude-opus-5-5", "claude-sonnet-5-5")).toBe(false);
    expect(sameModel("opus-1m", "claude-opus-5-6[1m]")).toBe(true);
    expect(sameModel("opus", "claude-opus-5-5")).toBe(false);
    expect(canonicalModelId("fable")).toBe("claude-fable-5-2");
    expect(canonicalModelId("not a model")).toBe("not a model");
  });

  it("labels tagged and untagged ids alike, Fable 5.1 as older", () => {
    expect(modelLabel("claude-opus-5-6")).toBe("Opus 5.6 (default)");
    expect(modelLabel("claude-opus-5-6[1m]")).toBe("Opus 5.6 (default)");
    expect(modelLabel("claude-sonnet-5-6")).toBe("Sonnet 5.6 (fast)");
    expect(modelLabel("claude-opus-5-5[1m]")).toBe("Opus 5.5");
    expect(modelLabel("claude-sonnet-5-5")).toBe("Sonnet 5.5");
    expect(modelLabel("claude-fable-5-2")).toMatch(/^Fable 5\.2/);
    expect(modelLabel("claude-fable-5-1[1m]")).toBe("Fable 5.1 (older)");
    expect(modelLabel("claude-sonnet-5[1m]")).toBe("Sonnet 5 1M");
    expect(modelLabel("future-model")).toBe("future-model");
  });

  it("still accepts older explicit ids as is, so existing configs keep working", () => {
    // A tag on a model that was not natively 1M is meaningful and kept.
    for (const id of ["claude-sonnet-5[1m]", "claude-opus-5[1m]", "claude-opus-4-8[1m]", "claude-haiku-4-5", "claude-fable-5-1"]) {
      expect(resolveModelName(id)).toBe(id);
    }
  });

  it("refuses provider/model names (the LiteLLM gateway that served them was removed)", () => {
    expect(resolveModelName("chatgpt/gpt-5.5")).toBeNull();
    expect(resolveModelName("openrouter/openai/gpt-4o-mini")).toBeNull();
  });

  it("accepts arbitrary direct model IDs", () => {
    expect(resolveModelName("claude-sonnet-5")).toBe("claude-sonnet-5");
    expect(resolveModelName("claude-sonnet-5[1m]")).toBe("claude-sonnet-5[1m]");
    expect(resolveModelName("claude-sonnet-5-1")).toBe("claude-sonnet-5-1");
    expect(resolveModelName("future-model-20270101")).toBe("future-model-20270101");
  });

  it("rejects unsafe model names", () => {
    expect(resolveModelName("claude sonnet 5")).toBeNull();
    expect(resolveModelName("../claude-sonnet-5")).toBeNull();
  });
});
