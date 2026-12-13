import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { withConfigLockSync } from "../config-file.js";
import { backupConfigFile } from "../agent/model-switch.js";
import { CONFIG_PATH, voiceLanguageSchema } from "../config.js";
import { writeJsonAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";
import type { WebVoiceSettings } from "../web/protocol.js";

/**
 * The web Config tab's voice language (config `voice.language`): what is set,
 * what this Mac can transcribe, and a change that is written to config.json
 * and used from the next voice message on (no restart).
 */
export interface VoiceSettingsAccess {
  view(): Promise<WebVoiceSettings>;
  set(language: string): Promise<VoiceSettingsChange>;
}

export type VoiceSettingsChange =
  | { ok: true; settings: WebVoiceSettings; changed: boolean }
  | { ok: false; reason: "speech_unavailable" | "speech_preparing" | "unsupported_language" | "write_failed" };

/** How long the page waits for the locale list (the first one builds the helper). */
export const VOICE_LOCALES_WAIT_MS = 15_000;

export interface VoiceSettingsDeps {
  /** The live config object's voice section; `language` is updated in place after a write. */
  voice: { language: string };
  /** Default: ~/.tomo/config.json. */
  configPath?: string;
  /** SpeechTranscriber.supportedLocales; null when on-device speech is not available. */
  locales(): Promise<string[] | null>;
  /** Copy config.json aside before it is rewritten (default: the config backup /model uses too). */
  backup?: () => void;
  waitMs?: number;
}

/**
 * config.json as it is on disk; {} only when nothing is there at all. A
 * symlink whose target is gone (a volume not mounted) throws rather than
 * reading as empty, so the write does not replace it with a near-empty file.
 */
function readConfig(path: string): Record<string, unknown> {
  try { lstatSync(path); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
  // Not an object (an array, a number): voice.language could not be kept in it.
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("config.json is not a JSON object");
  return parsed as Record<string, unknown>;
}

const PREPARING = Symbol("preparing");

/** BCP 47 compares case-insensitively; `_` is the same as `-`. */
const same = (a: string, b: string) => a.replace(/_/g, "-").toLowerCase() === b.replace(/_/g, "-").toLowerCase();

export function createVoiceSettings(deps: VoiceSettingsDeps): VoiceSettingsAccess {
  const waitMs = deps.waitMs ?? VOICE_LOCALES_WAIT_MS;
  // Past the wait the helper is still being built (the first build can take
  // minutes): reported as preparing, not unavailable, and the page asks again.
  const locales = async (): Promise<string[] | null | typeof PREPARING> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<typeof PREPARING>((resolve) => { timer = setTimeout(() => resolve(PREPARING), waitMs); timer.unref?.(); });
    try { return await Promise.race([deps.locales().catch(() => null), late]); }
    finally { clearTimeout(timer); }
  };
  const view = async (): Promise<WebVoiceSettings> => {
    const list = await locales();
    return list === PREPARING ? { language: deps.voice.language, locales: null, preparing: true } : { language: deps.voice.language, locales: list };
  };
  return {
    view,
    async set(requested) {
      const list = await locales();
      if (list === PREPARING) return { ok: false, reason: "speech_preparing" };
      if (!list) return { ok: false, reason: "speech_unavailable" };
      const parsed = voiceLanguageSchema.safeParse(requested);
      const match = parsed.success ? list.find((l) => same(l, parsed.data)) : undefined;
      if (!match) return { ok: false, reason: "unsupported_language" };
      if (same(match, deps.voice.language)) return { ok: true, settings: { language: deps.voice.language, locales: list }, changed: false };
      const configPath = deps.configPath ?? CONFIG_PATH;
      const backup = deps.backup ?? backupConfigFile;
      try {
        mkdirSync(dirname(configPath), { recursive: true });
        // Shared config lock, re-read inside it: other keys are kept as they are on disk.
        withConfigLockSync(configPath, () => {
          const cfg = readConfig(configPath);
          const voice = cfg.voice && typeof cfg.voice === "object" && !Array.isArray(cfg.voice) ? cfg.voice as Record<string, unknown> : {};
          cfg.voice = { ...voice, language: match };
          backup();
          // Through a config.json symlink to the file it names: the atomic
          // rename would otherwise put a plain file where the link was.
          writeJsonAtomicSync(lstatSync(configPath, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync(configPath) : configPath, cfg, { mode: 0o600 });
        });
      } catch (err) {
        log.error({ err }, "Failed to save voice.language");
        return { ok: false, reason: "write_failed" };
      }
      deps.voice.language = match;
      log.info({ language: match }, "Voice language changed from the web");
      return { ok: true, settings: { language: match, locales: list }, changed: true };
    },
  };
}
