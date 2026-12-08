import i18next from "i18next";
import { initReactI18next, Trans, useTranslation } from "react-i18next";
import { useSyncExternalStore } from "react";
import { DEFAULT_LOCALE, LOCALES, isLocale, matchLocale, resolveLocale, type Locale } from "../../../src/i18n/locales.js";
import type { WebResources } from "./resources.js";
import { CORE_NAMESPACES, coreResources } from "./core-resources.js";

export { LOCALES, localeName, type Locale } from "../../../src/i18n/locales.js";

declare module "i18next" {
  interface CustomTypeOptions {
    resources: WebResources;
    defaultNS: "common";
  }
}

/** The Settings choice, per browser. Absent: follow config `locale`, then the browser's language. */
const STORAGE_KEY = "tomo-locale";

export function storedLocale(): Locale | null {
  try { const value = localStorage.getItem(STORAGE_KEY); return isLocale(value) ? value : null; } catch { return null; }
}

/** The browser's languages in preference order (none outside a browser, so tests and SSR are English). */
function browserLanguages(): string[] {
  if (typeof window === "undefined" || typeof navigator === "undefined") return [];
  return [...(navigator.languages ?? []), navigator.language].filter(Boolean);
}

/**
 * config `locale` as the daemon served it on `<html data-tomo-locale>` (see
 * localizeIndexHtml), read before the first render, so the first paint is in
 * that language; bootstrap's `locale` updates it later.
 */
export function servedLocale(): string | undefined {
  if (typeof document === "undefined") return undefined;
  return document.documentElement.dataset.tomoLocale || undefined;
}
let configured: string | undefined = servedLocale();

/**
 * The UI's locale: the Settings choice, else config `locale`, else the
 * browser's language, else English.
 */
export function pickLocale(choice: Locale | null, config: string | undefined, browser: readonly string[]): Locale {
  return resolveLocale(choice, config, ...browser);
}

export const i18n = i18next.createInstance();
void i18n.use(initReactI18next).init({
  lng: pickLocale(storedLocale(), configured, browserLanguages()),
  fallbackLng: DEFAULT_LOCALE,
  supportedLngs: [...LOCALES],
  load: "currentOnly",
  resources: coreResources,
  ns: CORE_NAMESPACES,
  defaultNS: "common",
  // Bundled catalogs: usable at import, so components render translated text on the first paint (and in tests).
  initAsync: false,
  // React escapes.
  interpolation: { escapeValue: false },
  returnNull: false,
});

const registeredNamespaces = new Set<string>(CORE_NAMESPACES);
/** Register a lazy-route i18n namespace synchronously when its chunk loads. */
export function registerNamespace<K extends keyof WebResources>(ns: K, en: WebResources[K], zhHans: Record<string, unknown>): void {
  if (registeredNamespaces.has(ns)) return;
  registeredNamespaces.add(ns);
  i18n.addResourceBundle("en", ns, en, true, true);
  i18n.addResourceBundle("zh-Hans", ns, zhHans, true, true);
}

function syncDocument(): void {
  if (typeof document !== "undefined") document.documentElement.lang = i18n.language;
}
syncDocument();
i18n.on("languageChanged", syncDocument);

/** The active locale, for `Intl` (always one of LOCALES). */
export function locale(): Locale {
  return isLocale(i18n.language) ? i18n.language : DEFAULT_LOCALE;
}

/**
 * The locale numbers and dates are formatted in, given the UI language and
 * the browser's own language: the browser's regional tag when it is that UI
 * language (en-GB under English keeps day-month dates and its own clock;
 * zh-CN under 简体中文), else the UI locale itself (an en-US browser that
 * picked 简体中文 formats as zh-Hans). Never a region the reader did not choose.
 */
const formatLocaleCache = new Map<string, string>();
export function formatLocaleFor(ui: Locale, browser: string | undefined): string {
  if (!browser || matchLocale(browser) !== ui) return ui;
  const key = `${ui}\n${browser}`;
  let resolved = formatLocaleCache.get(key);
  if (resolved === undefined) {
    try { resolved = Intl.getCanonicalLocales(browser)[0] ?? ui; } catch { resolved = ui; }
    if (formatLocaleCache.size >= 32) formatLocaleCache.clear();
    formatLocaleCache.set(key, resolved);
  }
  return resolved;
}

/** The format locale now (see formatLocaleFor). Pass it to every `Intl` formatter. */
export function formatLocale(): string {
  return formatLocaleFor(locale(), typeof window === "undefined" || typeof navigator === "undefined" ? undefined : navigator.language);
}

/**
 * What a bootstrap means for the configured locale. Until one has arrived
 * (still connecting, locked out, or the connection failed: undefined or
 * null) "keep": the value the daemon served on `<html>` stands. Once one
 * has, its `locale` is the configuration, and unset means none (the
 * browser's language then decides).
 */
export function configuredLocaleUpdate(bootstrap: { locale?: string } | null | undefined): "keep" | { locale: string | undefined } {
  return bootstrap ? { locale: bootstrap.locale } : "keep";
}

/** Bootstrap arrived: config `locale` applies unless this browser picked one. */
export function applyConfiguredLocale(value: string | undefined): void {
  if (configured === value) return;
  configured = value;
  const next = pickLocale(storedLocale(), configured, browserLanguages());
  if (next !== i18n.language) void i18n.changeLanguage(next);
}

const listeners = new Set<() => void>();
/** Pick a language for this browser (null: follow the default again). */
export function setLocaleChoice(choice: Locale | null): void {
  try { if (choice) localStorage.setItem(STORAGE_KEY, choice); else localStorage.removeItem(STORAGE_KEY); } catch { /* Storage can be unavailable. */ }
  void i18n.changeLanguage(pickLocale(choice, configured, browserLanguages()));
  for (const listener of listeners) listener();
}

/** The Settings choice (null: default) and a way to change it. */
export function useLocaleChoice(): [Locale | null, (choice: Locale | null) => void] {
  const choice = useSyncExternalStore((fn) => { listeners.add(fn); return () => listeners.delete(fn); }, storedLocale, () => null);
  useTranslation();
  return [choice, setLocaleChoice];
}

export { Trans, useTranslation };
