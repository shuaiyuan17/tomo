import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const mocks = vi.hoisted(() => ({
  cfg: {} as Record<string, unknown>,
  select: vi.fn(),
  saveConfig: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
}));

vi.mock("@clack/prompts", () => ({
  select: mocks.select,
  isCancel: (v: unknown) => typeof v === "symbol",
  log: { info: mocks.info, success: mocks.success, warn: vi.fn() },
}));
vi.mock("../src/cli/config/shared.js", () => ({
  loadConfig: () => mocks.cfg,
  saveConfig: mocks.saveConfig,
}));

const { configLanguage, languageSummary } = await import("../src/cli/config/language.js");

describe("tomo config → Language (config `locale`)", () => {
  beforeEach(() => {
    mocks.cfg = { model: "m" };
    for (const m of [mocks.select, mocks.saveConfig, mocks.info, mocks.success]) m.mockReset();
  });

  it("sets and unsets locale, keeping the rest", async () => {
    mocks.select.mockResolvedValue("zh-Hans");
    await configLanguage();
    expect(mocks.cfg).toEqual({ model: "m", locale: "zh-Hans" });
    expect(mocks.saveConfig).toHaveBeenCalledWith(mocks.cfg);

    mocks.select.mockResolvedValue("unset");
    await configLanguage();
    expect(mocks.cfg).toEqual({ model: "m" });
  });

  it("Back and Ctrl-C change nothing", async () => {
    mocks.cfg = { locale: "en" };
    for (const answer of ["back", Symbol("cancel")]) {
      mocks.select.mockResolvedValue(answer);
      await configLanguage();
    }
    expect(mocks.saveConfig).not.toHaveBeenCalled();
    expect(mocks.cfg).toEqual({ locale: "en" });
  });

  it("offers exactly the shipped locales, and says when TOMO_LOCALE overrides the file", async () => {
    mocks.select.mockResolvedValue("back");
    await configLanguage();
    const { LOCALES } = await import("../src/i18n/locales.js");
    const values = (mocks.select.mock.calls[0][0] as { options: Array<{ value: string }> }).options.map((o) => o.value);
    expect(values.filter((v) => v !== "unset" && v !== "back")).toEqual([...LOCALES]);
    expect(languageSummary("zh-Hans", {})).toBe("Language: 简体中文 (Simplified Chinese)");
    expect(languageSummary(undefined, { TOMO_LOCALE: "en" })).toContain("TOMO_LOCALE=en is set and overrides config.json");
  });

  it("is in the tomo config menu", () => {
    const menu = readFileSync(join(import.meta.dirname, "..", "src", "cli", "config", "index.ts"), "utf8");
    expect(menu).toContain('if (choice === "language") await configLanguage();');
  });
});
