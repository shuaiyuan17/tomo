import i18next, { type ParseKeys, type TOptions } from "i18next";
import { config } from "../config.js";
import { DEFAULT_LOCALE, LOCALES, type Locale } from "./locales.js";
import { NAMESPACES, resources, type ServerNamespace, type ServerResources } from "./resources.js";

export type { Locale } from "./locales.js";

declare module "i18next" {
  interface CustomTypeOptions {
    resources: ServerResources;
    defaultNS: false;
  }
}

declare const ownerTextBrand: unique symbol;
/** The only type owner-facing outlets take, so fixed English cannot reach them except through {@link ownerT} or an explicit {@link raw}. */
export type OwnerText = string & { readonly [ownerTextBrand]: true };

/** Model output, names, library errors, typed values. Never fixed copy. */
export function raw(text: string): OwnerText {
  return text as OwnerText;
}

/** Join translated parts (lines of one reply). */
export function joinText(parts: readonly OwnerText[], separator = "\n"): OwnerText {
  return parts.join(separator) as OwnerText;
}

/** No current language: every message picks its locale, so one conversation's language never leaks into another's. */
const i18n = i18next.createInstance();
void i18n.init({
  fallbackLng: DEFAULT_LOCALE,
  supportedLngs: [...LOCALES],
  load: "currentOnly",
  resources,
  ns: NAMESPACES,
  defaultNS: false,
  // The catalogs are bundled: `t` works the moment this module is imported.
  initAsync: false,
  // Chat text is plain text.
  interpolation: { escapeValue: false },
  returnNull: false,
});

/** The locale owner-facing text is written in: config `locale`, else English. */
export function ownerLocale(): Locale {
  return config.locale ?? DEFAULT_LOCALE;
}

/** A translator for one namespace in one locale. Keys are checked against the English catalog by tsc. */
export type OwnerT<NS extends ServerNamespace> = (key: ParseKeys<NS>, options?: TOptions) => OwnerText;

/** `locale` read now by default. Numbers and dates via the `Intl`-backed formatters. */
export function ownerT<NS extends ServerNamespace>(ns: NS, locale: Locale = ownerLocale()): OwnerT<NS> {
  const fixed = i18n.getFixedT(locale, ns) as unknown as (key: string, options?: TOptions) => string;
  return (key, options) => fixed(key as string, options) as OwnerText;
}

/** Config `locale`, else the system default; text falls back to English instead. */
export function formatLocale(): Locale | undefined {
  return config.locale ?? undefined;
}

/** A date and time as `locale` writes it (`toLocaleString`); undefined is the system default. */
export function formatDateTime(value: number | Date, locale: Locale | undefined = formatLocale(), options?: Intl.DateTimeFormatOptions): string {
  return new Date(value).toLocaleString(locale, options);
}

/** A number as `locale` writes it (`Intl.NumberFormat`); undefined is the system default. */
export function formatNumber(value: number, locale: Locale | undefined = formatLocale(), options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale, options).format(value);
}
