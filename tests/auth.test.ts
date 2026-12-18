import { describe, expect, it } from "vitest";
import { anthropicAuthLabel, parseAnthropicAuthConfig } from "../src/auth.js";

describe("Anthropic auth config", () => {
  it("defaults to Claude subscription auth", () => {
    expect(parseAnthropicAuthConfig(undefined, {})).toEqual({
      method: "subscription",
      apiKey: null,
      apiKeySource: null,
      error: null,
    });
  });

  it("uses a configured API key", () => {
    expect(parseAnthropicAuthConfig({ method: "api-key", apiKey: " sk-config " }, {})).toEqual({
      method: "api-key",
      apiKey: "sk-config",
      apiKeySource: "config",
      error: null,
    });
  });

  it("infers API-key auth when a stored key has no explicit method", () => {
    expect(parseAnthropicAuthConfig({ apiKey: "sk-config" }, {}).method).toBe("api-key");
  });

  it("lets ANTHROPIC_API_KEY override file configuration", () => {
    expect(parseAnthropicAuthConfig(
      { method: "subscription" },
      { ANTHROPIC_API_KEY: " sk-env " },
    )).toEqual({
      method: "api-key",
      apiKey: "sk-env",
      apiKeySource: "environment",
      error: null,
    });
  });

  it("reports a selected API-key method with no key", () => {
    const auth = parseAnthropicAuthConfig({ method: "api-key" }, {});
    expect(auth.error).toContain("no API key is configured");
  });

  it("reports invalid methods without throwing during config import", () => {
    const auth = parseAnthropicAuthConfig({ method: "magic" }, {});
    expect(auth.method).toBe("subscription");
    expect(auth.error).toContain("Invalid Anthropic auth method");
  });

  const profiles = [
    { name: "main", configDir: "/profiles/main" },
    { name: "backup", configDir: "/profiles/backup" },
  ];

  it("keeps the subscription profiles in the listed order, from two up to eight", () => {
    expect(parseAnthropicAuthConfig({ profiles }, {})).toMatchObject({ method: "subscription", profiles, error: null });
    expect(parseAnthropicAuthConfig({ profiles }, { ANTHROPIC_API_KEY: "test" }).profiles).toBeUndefined();
    const many = Array.from({ length: 5 }, (_, i) => ({ name: `acct${i}`, configDir: `/profiles/${i}` }));
    expect(parseAnthropicAuthConfig({ profiles: many }, {})).toMatchObject({ profiles: many, error: null });
    const tooMany = Array.from({ length: 9 }, (_, i) => ({ name: `acct${i}`, configDir: `/profiles/${i}` }));
    expect(parseAnthropicAuthConfig({ profiles: tooMany }, {}).error).toContain("auth.profiles");
  });

  it.each([
    { value: [profiles[0]] }, { value: [...profiles, profiles[1]] }, { value: [...profiles, { name: "third", configDir: "/profiles/main" }] }, { value: [profiles[0], profiles[0]] },
    { value: [profiles[0], { name: "backup", configDir: "/profiles/../profiles/main" }] },
    { value: [profiles[0], { name: "backup", configDir: "relative/path" }] },
    { value: [profiles[0], { name: "a\nb", configDir: "/profiles/backup" }] },
    { value: null },
  ])("reports an invalid profile pair without throwing or enabling it", ({ value }) => {
    const auth = parseAnthropicAuthConfig({ profiles: value }, {});
    expect(auth.error).toContain("auth.profiles");
    expect(auth.profiles).toBeUndefined();
  });

  it("provides user-facing method labels", () => {
    expect(anthropicAuthLabel("subscription")).toBe("Claude subscription");
    expect(anthropicAuthLabel("api-key")).toBe("Anthropic API key");
  });
});
