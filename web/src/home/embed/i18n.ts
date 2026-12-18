import i18next from "i18next";
import { LOCALES } from "../../../../src/i18n/locales.js";
import { home as en } from "../../i18n/catalogs/en/home.js";
import { home as zhHans } from "../../i18n/catalogs/zh-Hans/home.js";

/**
 * The room's words alone (signs, the weather), standing in for
 * `web/src/i18n` in the embedded page (vite.embed.config.ts): no React, no
 * other catalog. The app says which language (`display`).
 */
export const i18n = i18next.createInstance();
void i18n.init({
  lng: "en", fallbackLng: "en", supportedLngs: [...LOCALES],
  resources: { en: { home: en }, "zh-Hans": { home: zhHans } }, ns: ["home"], defaultNS: "home",
  initAsync: false, interpolation: { escapeValue: false }, returnNull: false,
});
