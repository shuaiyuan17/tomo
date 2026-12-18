import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cfg: {} as Record<string, unknown>,
  select: vi.fn(),
  text: vi.fn(),
  prepare: vi.fn(),
  password: vi.fn(),
  saveConfig: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("@clack/prompts", () => ({
  select: mocks.select,
  text: mocks.text,
  password: mocks.password,
  isCancel: () => false,
  log: {
    info: mocks.info,
    success: mocks.success,
    warn: mocks.warn,
  },
}));

vi.mock("../src/cli/config/shared.js", () => ({
  SDK_SESSIONS_DIR: "/tomo-history",
  loadConfig: () => mocks.cfg,
  saveConfig: mocks.saveConfig,
}));

vi.mock("../src/cli/config/profile-history.js", () => ({ prepareProfileHistory: mocks.prepare }));

const { configAnthropicAuth } = await import("../src/cli/config/auth.js");

describe("tomo config Anthropic auth", () => {
  beforeEach(() => {
    mocks.cfg = {};
    mocks.select.mockReset();
    mocks.text.mockReset();
    mocks.prepare.mockReset();
    mocks.password.mockReset();
    mocks.saveConfig.mockReset();
    mocks.info.mockReset();
    mocks.success.mockReset();
    mocks.warn.mockReset();
    vi.unstubAllEnvs();
  });

  it("sets up history and saves N accounts in order, turning on only the profiles experiment", async () => {
    mocks.select.mockResolvedValue("profiles");
    mocks.text.mockResolvedValueOnce("3").mockResolvedValueOnce("/profiles/one").mockResolvedValueOnce("/profiles/two").mockResolvedValueOnce("/profiles/three");
    await configAnthropicAuth();
    const expected = [
      { name: "account1", configDir: "/profiles/one" }, { name: "account2", configDir: "/profiles/two" }, { name: "account3", configDir: "/profiles/three" },
    ];
    expect(mocks.prepare).toHaveBeenCalledWith(expected, "/tomo-history");
    expect(mocks.saveConfig).toHaveBeenCalledWith({
      auth: { method: "subscription", profiles: expected }, experimental: { subscriptionProfiles: true },
    });
  });

  it("grows from two accounts to three keeping the first two", async () => {
    const two = [{ name: "a", configDir: "/p/a" }, { name: "b", configDir: "/p/b" }];
    mocks.cfg = { auth: { method: "subscription", profiles: two }, experimental: { subscriptionProfiles: true } };
    mocks.select.mockResolvedValue("profiles");
    mocks.text.mockResolvedValueOnce("3").mockResolvedValueOnce("/p/a").mockResolvedValueOnce("/p/b").mockResolvedValueOnce("/p/c");
    await configAnthropicAuth();
    expect(mocks.saveConfig).toHaveBeenCalledWith(expect.objectContaining({
      auth: { method: "subscription", profiles: [...two, { name: "account3", configDir: "/p/c" }] },
    }));
  });

  it("does not activate profiles when the history cannot be shared", async () => {
    mocks.select.mockResolvedValue("profiles");
    mocks.text.mockResolvedValueOnce("2").mockResolvedValueOnce("/profiles/one").mockResolvedValueOnce("/profiles/two");
    mocks.prepare.mockRejectedValue(new Error("existing history"));
    await expect(configAnthropicAuth()).rejects.toThrow("existing history");
    expect(mocks.saveConfig).not.toHaveBeenCalled();
  });

  it("stores API-key authentication", async () => {
    mocks.select.mockResolvedValue("api-key");
    mocks.password.mockResolvedValue("sk-ant-test");

    await configAnthropicAuth();

    expect(mocks.cfg.auth).toEqual({ method: "api-key", apiKey: "sk-ant-test" });
    expect(mocks.saveConfig).toHaveBeenCalledWith(mocks.cfg);
  });

  it("keeps an existing key when the password prompt is blank", async () => {
    mocks.cfg = { auth: { method: "api-key", apiKey: "sk-existing" } };
    mocks.select.mockResolvedValue("api-key");
    mocks.password.mockResolvedValue("");

    await configAnthropicAuth();

    expect(mocks.cfg.auth).toEqual({ method: "api-key", apiKey: "sk-existing" });
  });

  it("removes the stored key when switching to subscription auth", async () => {
    mocks.cfg = { auth: { method: "api-key", apiKey: "sk-existing" } };
    mocks.select.mockResolvedValue("subscription");

    await configAnthropicAuth();

    expect(mocks.cfg.auth).toEqual({ method: "subscription" });
    expect(mocks.saveConfig).toHaveBeenCalledWith(mocks.cfg);
  });

  it("warns when ANTHROPIC_API_KEY overrides the subscription selection", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-env");
    mocks.select.mockResolvedValue("subscription");

    await configAnthropicAuth();

    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining("overrides config.json"));
  });
});
