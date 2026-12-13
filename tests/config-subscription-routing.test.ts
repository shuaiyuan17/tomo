import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cfg: {} as Record<string, unknown>, select: vi.fn(), confirm: vi.fn(), info: vi.fn(), save: vi.fn(),
}));
vi.mock("@clack/prompts", () => ({
  select: mocks.select, confirm: mocks.confirm, isCancel: (v: unknown) => typeof v === "symbol",
  log: { info: mocks.info, success: vi.fn() },
}));
vi.mock("../src/cli/config/shared.js", () => ({ loadConfig: () => mocks.cfg, saveConfig: mocks.save }));
import { configSubscriptionRouting } from "../src/cli/config/subscription-routing.js";

describe("the owner's subscription switching choice", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cfg = { model: "existing" };
  });

  it.each([false, Symbol("cancel")])("leaves the file intact when confirmation is declined or cancelled", async (choice) => {
    mocks.select.mockResolvedValue("codex");
    mocks.confirm.mockResolvedValue(choice);
    await configSubscriptionRouting();
    expect(mocks.info).toHaveBeenCalledWith(expect.stringMatching(/Anthropic and OpenAI.*recent visible text/));
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ initialValue: false }));
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.cfg).toEqual({ model: "existing" });
  });

  it("saves the chosen order after consent and can turn switching off again", async () => {
    mocks.cfg.locale = "zh-Hans";
    mocks.select.mockResolvedValueOnce("codex").mockResolvedValueOnce("off");
    mocks.confirm.mockResolvedValueOnce(true);
    await configSubscriptionRouting();
    expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining("最近你在私聊里看到的对话文字"));
    expect(mocks.cfg).toEqual({ model: "existing", locale: "zh-Hans", subscriptionRouting: { enabled: true, preferred: "codex" } });
    await configSubscriptionRouting();
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.cfg.subscriptionRouting).toEqual({ enabled: false, preferred: "codex" });
    expect(mocks.save).toHaveBeenCalledTimes(2);
  });
});
