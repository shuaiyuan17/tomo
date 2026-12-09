import * as p from "@clack/prompts";
import { isLocale, type Locale } from "../../i18n/locales.js";
import { loadConfig, saveConfig } from "./shared.js";

const LABELS: Record<Locale, string> = { en: "English", "zh-Hans": "简体中文 (Simplified Chinese)" };

/** What `tomo config` → Language shows as the current setting. */
export function languageSummary(current: unknown, env: NodeJS.ProcessEnv = process.env): string {
  const set = isLocale(current) ? LABELS[current] : "not set (English; the web UI follows your browser)";
  const override = env.TOMO_LOCALE?.trim();
  return override ? `Language: ${set}. TOMO_LOCALE=${override} is set and overrides config.json.` : `Language: ${set}`;
}

/** Set config `locale`: the language of Tomo's own messages and the web UI's default. */
export async function configLanguage(): Promise<void> {
  const cfg = loadConfig();
  p.log.info(languageSummary(cfg.locale));
  const choice = await p.select({
    message: "Language for Tomo's own messages (notices, command replies) and the web UI's default",
    options: [
      { value: "en", label: LABELS.en },
      { value: "zh-Hans", label: LABELS["zh-Hans"] },
      { value: "unset", label: "Not set", hint: "English; the web UI follows your browser" },
      { value: "back", label: "Back" },
    ],
    initialValue: isLocale(cfg.locale) ? cfg.locale : "unset",
  });
  if (p.isCancel(choice) || choice === "back") return;
  if (choice === "unset") delete cfg.locale;
  else cfg.locale = choice;
  saveConfig(cfg);
  p.log.success(choice === "unset" ? "Language unset (English)" : `Language set to ${LABELS[choice as Locale]}`);
}
