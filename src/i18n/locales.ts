/** Pure (only `Intl`), so the web uses the same resolution. Missing keys fall back to English. */
export const LOCALES = ["en", "zh-Hans"] as const;
export type Locale = typeof LOCALES[number];
export const DEFAULT_LOCALE: Locale = "en";

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (LOCALES as readonly string[]).includes(value);
}

/** `maximize` supplies the script: `zh-CN` matches Simplified, `zh-TW` matches nothing rather than the wrong script. */
export function matchLocale(tag: string | null | undefined): Locale | null {
  if (!tag) return null;
  let locale: Intl.Locale;
  try { locale = new Intl.Locale(tag).maximize(); } catch { return null; }
  if (locale.language === "en") return "en";
  if (locale.language === "zh" && locale.script === "Hans") return "zh-Hans";
  return null;
}

/** The first candidate that matches a shipped locale, else English. */
export function resolveLocale(...candidates: ReadonlyArray<string | null | undefined>): Locale {
  for (const candidate of candidates) {
    const match = matchLocale(candidate);
    if (match) return match;
  }
  return DEFAULT_LOCALE;
}

/** A locale's own name for itself ("English", "中文（简体）"), from `Intl.DisplayNames`. */
export function localeName(locale: Locale): string {
  try { return new Intl.DisplayNames([locale], { type: "language" }).of(locale) ?? locale; } catch { return locale; }
}
