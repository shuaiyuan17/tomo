import { describe, expect, it } from "vitest";
import { modelChoices } from "../src/agent/model-switch.js";
import { effortText, modelErrorText, pickTarget, switchCopy } from "../web/src/model-picker.js";

describe("Model page copy", () => {
  it("names both models in the confirm, resolves listed aliases, and words refusals", () => {
    const view = { options: modelChoices() };
    expect(pickTarget(view, " Sonnet ")).toEqual({ id: "claude-sonnet-5-6", label: "Sonnet 5.6 (fast)" });
    expect(pickTarget(view, "claude-opus-4-8")).toEqual({ id: "claude-opus-4-8", label: "claude-opus-4-8" });
    expect(pickTarget(view, "  ")).toBeNull();
    const copy = switchCopy({ id: "a", label: "Opus 5.5" }, { id: "b", label: "Haiku 5.5" });
    expect(copy.title).toBe("Switch to Haiku 5.5?");
    expect(copy.body).toContain("from Opus 5.5 to Haiku 5.5");
    expect(copy.body).toContain("from the next message");
    expect(modelErrorText("turn_in_flight", "Tomo")).toContain("Tomo is in the middle of a reply");
    expect(modelErrorText("something_else", "Tomo")).toContain("could not be confirmed");
  });
});

describe("Model page effort", () => {
  it("words each source", () => {
    expect(effortText({ level: "low", source: "session" })).toContain("chosen for this conversation");
    expect(effortText({ level: "high", source: "global" })).toBe("high, the default from config.json.");
    expect(effortText({ level: null, source: "sdk-default" })).toContain("model's own default");
  });
});
