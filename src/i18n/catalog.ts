/**
 * Catalog shape rules for the daemon's and the web's catalogs
 * (src/i18n/AGENTS.md). Pure types and helpers, no i18next. A language keeps
 * only the plural categories it has: `_other` wherever English has one.
 */
const OPTIONAL_PLURAL_SUFFIXES = ["_zero", "_one", "_two", "_few", "_many"] as const;

/** `K` without an optional plural suffix (`msgs_one` → `msgs`); never when it has none. */
type OptionalPluralSuffix = typeof OPTIONAL_PLURAL_SUFFIXES[number];
type StripOptionalPlural<K> =
  K extends `${infer B}_zero` ? B : K extends `${infer B}_one` ? B : K extends `${infer B}_two` ? B
    : K extends `${infer B}_few` ? B : K extends `${infer B}_many` ? B : never;
/** An optional suffix AND an `_other` in the family; `step_one` alone is an ordinary key. */
type IsOptionalPlural<T, K> = [StripOptionalPlural<K>] extends [never] ? false
  : `${StripOptionalPlural<K> & string}_other` extends keyof T ? true : false;

/** Beside any `_other`, a translation may add plural forms English lacks; which ones a language uses is tested against `Intl.PluralRules`. */
export type Translation<T> = {
  -readonly [K in keyof T as IsOptionalPlural<T, K> extends true ? never : K]: T[K] extends string ? string : Translation<T[K]>;
} & {
  -readonly [K in keyof T as IsOptionalPlural<T, K> extends true ? K : never]?: string;
} & {
  -readonly [K in keyof T as K extends `${infer B}_other` ? `${B}${OptionalPluralSuffix}` : never]?: string;
};

/** A nested catalog as `key.path → text` (leaves only). */
export function flattenCatalog(catalog: object, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, entry] of Object.entries(catalog)) {
    const value: unknown = entry;
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") out.set(path, value);
    else if (value && typeof value === "object") for (const [k, v] of flattenCatalog(value, path)) out.set(k, v);
  }
  return out;
}

/** The suffix is dropped only for `_other` or a family that has one, as in {@link Translation}. */
export function baseKey(key: string, keys: ReadonlySet<string> | ReadonlyMap<string, unknown>): string {
  if (key.endsWith("_other")) return key.slice(0, -"_other".length);
  for (const suffix of OPTIONAL_PLURAL_SUFFIXES) {
    if (key.endsWith(suffix) && keys.has(`${key.slice(0, -suffix.length)}_other`)) return key.slice(0, -suffix.length);
  }
  return key;
}

/** True when `key` is a plural form a translation may omit (see {@link Translation}). */
export function isOptionalPluralForm(key: string, keys: ReadonlySet<string> | ReadonlyMap<string, unknown>): boolean {
  return !key.endsWith("_other") && baseKey(key, keys) !== key;
}

/** The `{{name}}` / `{{name, format}}` placeholders a text interpolates. */
export function placeholdersOf(text: string): Set<string> {
  return new Set([...text.matchAll(/\{\{\s*([\w.]+)\s*(?:,[^}]*)?\}\}/g)].map((m) => m[1]!));
}
