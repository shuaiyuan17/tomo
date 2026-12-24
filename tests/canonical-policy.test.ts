import { describe, expect, it } from "vitest";
import { canonicalPolicy } from "../src/permissions/policy-levels.js";
import type { GroupPolicyEntry } from "../src/permissions/policy-config.js";

// The entry the page edits, written out key by key: the order is what a save
// writes to config.json. What it means: tests/group-policy-edit.test.ts.

const written = (entry: GroupPolicyEntry) => JSON.stringify(canonicalPolicy(entry));

describe("canonicalPolicy", () => {
  it("keeps each setting that differs from its level, in the order a save writes them", () => {
    expect(written({ outside: "refuse", preset: "unsandboxed" })).toBe('{"preset":"unsandboxed","outside":"refuse"}');
    expect(written({ fileWrite: false })).toBe('{"fileWrite":false}');
    expect(written({ tomoTools: { deny: ["send_message"] } })).toBe('{"tomoTools":{"deny":["send_message"]}}');
    expect(written({ preset: "qa", fileWrite: true, shell: "sandboxed" })).toBe('{"preset":"qa","shell":"sandboxed","fileWrite":true}');
    expect(written({ outside: "refuse", localhost: true, privateMemory: "not-loaded", subsessions: true, mcpServers: ["gh"], files: { write: ["/w"], read: ["/r"] } }))
      .toBe('{"files":{"read":["/r"],"write":["/w"]},"localhost":true,"privateMemory":"not-loaded","outside":"refuse","mcpServers":["gh"],"subsessions":true}');
  });

  it("writes only the parts of memory that differ", () => {
    expect(written({ memory: { core: false } })).toBe('{"memory":{"core":false}}');
    expect(written({ memory: { visible: ["a/"], core: false } })).toBe('{"memory":{"visible":["a"],"core":false}}');
    expect(written({ memory: { visible: [] } })).toBe('{"memory":{"visible":[]}}');
  });

  it("drops a deny list equal to its level's, in any order", () => {
    expect(written({ tomoTools: { deny: [] } })).toBe("{}");
    expect(written({ preset: "work", files: { write: ["/w"] }, tomoTools: { deny: [] } })).toBe('{"preset":"work","files":{"write":["/w"]}}');
  });

  it("puts spending, the model, strict delivery and grants after the settings", () => {
    const grants = { g1: { path: "/p", access: "read" as const } };
    expect(written({ grants, strictDelivery: true, model: "", budget: { dailyUsd: 1 }, fileWrite: false }))
      .toBe('{"fileWrite":false,"budget":{"dailyUsd":1},"model":"","strictDelivery":true,"grants":{"g1":{"path":"/p","access":"read"}}}');
    expect(written({ model: "m", subsessions: true, preset: "unsandboxed" })).toBe('{"preset":"unsandboxed","subsessions":true,"model":"m"}');
  });

  it("gives back an entry in conflict with itself as it is", () => {
    const entry: GroupPolicyEntry = { model: "x", shell: "unsandboxed", apps: false };
    expect(canonicalPolicy(entry)).toBe(entry);
  });
});
