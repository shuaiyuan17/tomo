import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVoiceSettings, type VoiceSettingsAccess } from "../src/voice/settings.js";
import { WatchBus } from "../src/watch/bus.js";
import { createVoiceTranscriber } from "../src/voice/inbound.js";
import type { SpeechEngine } from "../src/voice/speech.js";
import { WebChannel } from "../src/channels/web.js";
import { WebError } from "../src/web/protocol.js";

let dir: string;
let configPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-voice-settings-"));
  configPath = join(dir, "config.json");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const LOCALES = ["en-GB", "en-US", "ja-JP", "zh-CN", "zh-TW"];
const saved = () => JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>;

describe("voice language from the web", () => {
  it("writes voice.language to config.json, keeps the other keys, and the next transcription uses it", async () => {
    writeFileSync(configPath, JSON.stringify({ model: "sonnet", voice: { language: "en-US", other: 1 } }));
    const voice = { language: "en-US" };
    const backup = vi.fn();
    const settings = createVoiceSettings({ voice, configPath, locales: async () => LOCALES, backup });
    expect(await settings.view()).toEqual({ language: "en-US", locales: LOCALES });

    // zh_cn is the same locale as zh-CN; the offered spelling is kept.
    const outcome = await settings.set("zh_cn");
    expect(outcome).toEqual({ ok: true, changed: true, settings: { language: "zh-CN", locales: LOCALES } });
    expect(saved()).toEqual({ model: "sonnet", voice: { language: "zh-CN", other: 1 } });
    expect(backup).toHaveBeenCalledOnce();
    expect(voice.language).toBe("zh-CN");

    const engine: SpeechEngine = {
      transcribe: vi.fn(async (_path: string, locale: string) => ({ ok: true as const, text: "你好", locale })),
      supportedLocales: async () => LOCALES,
    };
    const transcribe = createVoiceTranscriber(engine, () => voice.language);
    await transcribe("/tmp/a.caf");
    expect(engine.transcribe).toHaveBeenCalledWith("/tmp/a.caf", "zh-CN", undefined);
  });

  it("creates the file when there is none, and changes nothing for the language already set", async () => {
    const voice = { language: "en-US" };
    const settings = createVoiceSettings({ voice, configPath, locales: async () => LOCALES, backup: () => {} });
    expect(await settings.set("en-us")).toMatchObject({ ok: true, changed: false });
    expect(existsSync(configPath)).toBe(false);
    expect(await settings.set("ja-JP")).toMatchObject({ ok: true, changed: true });
    expect(saved()).toEqual({ voice: { language: "ja-JP" } });
  });

  it("writes through a working config symlink to the file it names, keeping the link", async () => {
    const real = join(dir, "volume", "config.json");
    mkdirSync(join(dir, "volume"));
    writeFileSync(real, JSON.stringify({ model: "sonnet" }));
    symlinkSync(real, configPath);
    const voice = { language: "en-US" };
    const settings = createVoiceSettings({ voice, configPath, locales: async () => LOCALES, backup: () => {} });
    expect(await settings.set("ja-JP")).toMatchObject({ ok: true, changed: true });
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf-8"))).toEqual({ model: "sonnet", voice: { language: "ja-JP" } });
  });

  it("refuses a config.json that is not a JSON object, leaving it and the live language alone", async () => {
    writeFileSync(configPath, "[1]");
    const voice = { language: "en-US" };
    const settings = createVoiceSettings({ voice, configPath, locales: async () => LOCALES, backup: () => {} });
    expect(await settings.set("ja-JP")).toEqual({ ok: false, reason: "write_failed" });
    expect(readFileSync(configPath, "utf-8")).toBe("[1]");
    expect(voice.language).toBe("en-US");
  });

  it("refuses to write through a config symlink whose target is gone, leaving the link in place", async () => {
    symlinkSync(join(dir, "unmounted", "config.json"), configPath);
    const voice = { language: "en-US" };
    const settings = createVoiceSettings({ voice, configPath, locales: async () => LOCALES, backup: () => {} });
    expect(await settings.set("ja-JP")).toEqual({ ok: false, reason: "write_failed" });
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(voice.language).toBe("en-US");
  });

  it("while the helper is still being built: preparing, not unavailable, and a pick is refused as such", async () => {
    const voice = { language: "en-US" };
    const settings = createVoiceSettings({ voice, configPath, locales: () => new Promise(() => {}), backup: () => {}, waitMs: 5 });
    expect(await settings.view()).toEqual({ language: "en-US", locales: null, preparing: true });
    expect(await settings.set("ja-JP")).toEqual({ ok: false, reason: "speech_preparing" });
    expect(existsSync(configPath)).toBe(false);
  });

  it("refuses a language this Mac can't transcribe, or any when speech is unavailable, writing nothing", async () => {
    writeFileSync(configPath, "{}");
    const voice = { language: "en-US" };
    const settings = createVoiceSettings({ voice, configPath, locales: async () => LOCALES, backup: () => {} });
    expect(await settings.set("fr-FR")).toEqual({ ok: false, reason: "unsupported_language" });
    expect(await settings.set("not a locale")).toEqual({ ok: false, reason: "unsupported_language" });
    const off = createVoiceSettings({ voice, configPath, locales: async () => null, backup: () => {} });
    expect(await off.view()).toEqual({ language: "en-US", locales: null });
    expect(await off.set("zh-CN")).toEqual({ ok: false, reason: "speech_unavailable" });
    const broken = createVoiceSettings({ voice, configPath, locales: () => Promise.reject(new Error("boom")), backup: () => {} });
    expect(await broken.view()).toEqual({ language: "en-US", locales: null });
    expect(saved()).toEqual({});
    expect(voice.language).toBe("en-US");
  });

  it("keeps the old language when config.json can't be written", async () => {
    mkdirSync(configPath); // a directory where the file should be
    const voice = { language: "en-US" };
    const settings = createVoiceSettings({ voice, configPath, locales: async () => LOCALES, backup: () => {} });
    expect(await settings.set("zh-CN")).toEqual({ ok: false, reason: "write_failed" });
    expect(voice.language).toBe("en-US");
  });
});

describe("WebChannel voice language", () => {
  const channel = (voice?: VoiceSettingsAccess) =>
    new WebChannel({ name: "owner", telegram: ["test-owner"], imessage: [] }, new WatchBus(), voice ? { voice } : {});

  it("answers the view and the change, and names each refusal", async () => {
    const voice = { language: "en-US" };
    const web = channel(createVoiceSettings({ voice, configPath, locales: async () => LOCALES, backup: () => {} }));
    expect(await web.voiceSettings()).toEqual({ language: "en-US", locales: LOCALES });
    expect(await web.setVoiceLanguage("zh-TW")).toEqual({ language: "zh-TW", locales: LOCALES });
    await expect(web.setVoiceLanguage("xx-XX")).rejects.toMatchObject({ status: 422, code: "unsupported_language" });
    const off = channel(createVoiceSettings({ voice, configPath, locales: async () => null, backup: () => {} }));
    await expect(off.setVoiceLanguage("zh-CN")).rejects.toMatchObject({ status: 409, code: "speech_unavailable" });
    await expect(channel().voiceSettings()).rejects.toBeInstanceOf(WebError);
  });
});
