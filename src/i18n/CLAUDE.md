# i18n (daemon and web)

i18next on both sides, English as the source. Locales: `en`, `zh-Hans` (`locales.ts`).

- **Translated**: fixed text Tomo writes to people. The web UI, chat-command replies, the Telegram command menu, and notices to the owner (permission, error, MCP, cron).
- **Not translated**: anything for the model (system prompt, tomo-event bodies, heartbeat prompts, tool descriptions and results, permission outcomes told to the agent), model output, logs, the CLI.
- **Catalogs**: one namespace per feature, as TS files: `src/i18n/catalogs/<locale>/<ns>.ts` and `web/src/i18n/catalogs/<locale>/<ns>.ts`. English is `export const <ns> = { ... } as const`; a translation exports the same name `satisfies Translation<typeof en>` (`catalog.ts`), so a missing, extra or misspelled key fails `tsc`. Register each namespace in that side's `resources.ts`.
- **Keys** are written out in full at the call site (`t("status.title")`) on a translator bound to its namespace (`ownerT("ns")`, `useTranslation("ns")`, a parameter typed `OwnerT<"ns">` / `TFunction<"ns">`, or an `ns:key` literal). `tests/i18n-catalogs.test.ts` fails on a key nothing uses and on placeholders that differ between locales. A key built at runtime is declared in its file with `// i18n-dynamic: ns:prefix*`.
- **Plurals**: CLDR forms (`key_one` / `key_other` + `{ count }`). Chinese needs only `_other`; any language may add `_zero` beside an `_other`. A suffix counts as a plural only when its family has an `_other`, so `step_one` alone is an ordinary key.
- **Values**: interpolate with `{{name}}`, never join translated fragments. Numbers, dates and relative times go through `Intl` with the active locale passed in.
- **Daemon**: no global language. `ownerT(ns)` translates into `config.locale` (unset: English). An owner-facing outlet takes `OwnerText`, which only `ownerT(...)` produces. Model output or a value a person typed passes through `raw(text)`, never fixed copy; `raw` is allowed only in the files of `RAW_ALLOWLIST` (`tests/i18n-catalogs.test.ts`).
- **Web**: the Settings choice (localStorage), else config `locale`, else `navigator.language`, else English. `eslint-plugin-i18next` flags literal JSX text and user-visible attributes.
- **Chinese copy**: short and natural, as a Chinese app would say it, full-width punctuation. Product terms people say in English stay in English (session, agent, MCP, token, cron, Telegram).
