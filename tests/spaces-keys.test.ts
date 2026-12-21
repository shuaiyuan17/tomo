import { describe, expect, it } from "vitest";
import { isGroupSessionKey, parseRawSessionKey, privateReplyTargetFromSessionKey, sessionKind, spaceIdFromSessionKey, spaceSessionKey } from "../src/sessions/keys.js";
import { chooseRuntime } from "../src/runtime/select.js";

// A `space:` key is its own kind: never a raw chat key (so never a private reply target), never a group.

describe("space session keys", () => {
  it("are their own kind, and no chat", () => {
    expect(spaceSessionKey("c1")).toBe("space:c1");
    expect(sessionKind("space:c1")).toBe("space");
    expect(parseRawSessionKey("space:c1")).toBeUndefined();
    expect(privateReplyTargetFromSessionKey("space:c1")).toBeUndefined();
    expect(isGroupSessionKey("space:c1")).toBe(false);
  });

  it("carry only the store's ids", () => {
    expect(spaceIdFromSessionKey("space:c12")).toBe("c12");
    for (const key of ["space:", "space:c0", "space:../c1", "space:c1/x", "task:s1", "dm:owner"]) expect(spaceIdFromSessionKey(key), key).toBeUndefined();
  });
});

describe("a space on OpenCode", () => {
  const opencode = { enabled: true, models: ["openai/gpt-test"] };
  it("runs there on a listed model, like the owner's own conversation", () => {
    expect(chooseRuntime({ key: "space:c1", model: "openai/gpt-test", opencode, ownerKey: "dm:owner" })).toEqual({ runtime: "opencode", model: { providerID: "openai", modelID: "gpt-test" } });
  });
  it("not without an owner, nor on a model that is not listed", () => {
    expect(chooseRuntime({ key: "space:c1", model: "openai/gpt-test", opencode, ownerKey: undefined }).runtime).toBe("claude");
    expect(chooseRuntime({ key: "space:c1", model: "openai/other", opencode, ownerKey: "dm:owner" }).runtime).toBe("claude");
  });
});
