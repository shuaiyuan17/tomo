import { log } from "../logger.js";
import { unsaidQuote, type OwnerWords } from "../sessions/owner-said.js";
import type { WebSetting, WebSettingKey, WebSettingValue } from "../web/protocol.js";
import { settingFacts, type WebSettingsAccess } from "./web-settings.js";

/**
 * The Study's Settings as Tomo reads and changes them for the owner (the
 * `settings` tool): the page's own list, checks and save. A `pageOnly` key is
 * shown and never changed. Who may ask is the tool's to judge
 * (mcp/settings-tools.ts); that the owner's words are theirs is checked here.
 */
export interface TomoSettingsDeps {
  settings: WebSettingsAccess;
  /** What the owner themselves wrote lately in the conversation `key`. Throws when it cannot be read. */
  ownerSaid(key: string): OwnerWords[];
  /** A setting was saved: an open page reads them again. */
  changed(): void;
}

export interface ListedSetting {
  key: WebSettingKey;
  about: string;
  value: WebSettingValue;
  takes: string;
  applies: "at once" | "after a restart";
  /** What Tomo runs with until the restart. */
  running?: WebSettingValue;
  /** The environment variable that sets it. */
  set_by_env?: string;
  page_only?: string;
}

type SettingsList = { ok: true; settings: ListedSetting[] } | { ok: false; error: string };
type SettingChange =
  | { ok: true; key: WebSettingKey; from: WebSettingValue; to: WebSettingValue; in_force: boolean }
  | { ok: false; error: string };

export interface TomoSettings {
  list(): SettingsList;
  /** Change one setting because the owner asked for it in the conversation `from`; `quote`: their words. */
  change(from: string, key: string, value: WebSettingValue, quote: readonly string[]): SettingChange;
}

const UNREADABLE = "config.json could not be read, so the settings are not known.";
const shown = (value: WebSettingValue) => JSON.stringify(value);

function listed(setting: WebSetting): ListedSetting {
  const facts = settingFacts(setting.key);
  return {
    key: setting.key, about: facts.about, value: setting.value, takes: facts.takes, applies: setting.apply === "live" ? "at once" : "after a restart",
    ...(setting.pending ? { running: setting.running } : {}),
    ...(setting.env ? { set_by_env: setting.env } : {}),
    ...(facts.pageOnly !== undefined ? { page_only: facts.pageOnly } : {}),
  };
}

export function createTomoSettings(deps: TomoSettingsDeps): TomoSettings {
  const refused = (error: string): SettingChange => ({ ok: false, error: `${error} Nothing was changed.` });

  /** Why the quotes do not stand for the owner asking, or undefined. */
  const unasked = (from: string, quote: readonly string[]): string | undefined => {
    if (quote.length === 0) return "A setting is changed only when the owner asks for it: `quote` their own words asking, verbatim from this conversation.";
    let said: OwnerWords[];
    try { said = deps.ownerSaid(from); } catch (err) {
      log.warn({ err, from }, "Could not read what the owner wrote; their words could not be checked");
      return "The owner's messages here could not be read, so the quote could not be checked.";
    }
    const missing = unsaidQuote(said, quote);
    return missing === undefined ? undefined
      : `A quote is the owner's own words, verbatim, from one of their last few messages in this conversation, and "${missing.length > 80 ? `${missing.slice(0, 80)}…` : missing}" is in none of them.`;
  };

  return {
    list() {
      const view = deps.settings.view();
      return view.ok ? { ok: true, settings: view.settings.map(listed) } : { ok: false, error: UNREADABLE };
    },
    change(from, key, value, quote) {
      const view = deps.settings.view();
      if (!view.ok) return refused(UNREADABLE);
      const setting = view.settings.find((s) => s.key === key);
      if (!setting) return refused(`There is no setting "${key}". They are: ${view.settings.map((s) => s.key).join(", ")}.`);
      const facts = settingFacts(setting.key);
      if (facts.pageOnly !== undefined) return refused(`${key} is the owner's to change, in the web UI (Study, Config, Settings): ${facts.pageOnly}.`);
      const why = unasked(from, quote);
      if (why !== undefined) return refused(why);
      const result = deps.settings.save(setting.key, value, setting.value);
      if (result.ok) {
        deps.changed();
        const now = result.setting;
        return { ok: true, key: now.key, from: setting.value, to: now.value, in_force: now.value === now.running };
      }
      switch (result.error) {
        case "env_override": return refused(`${key} is set by the environment variable ${result.env ?? setting.env}, which wins over the setting: it has to be changed or removed where Tomo is started.`);
        case "invalid": return refused(`${key} takes ${facts.takes}; ${shown(value)} is not that.`);
        case "changed": return refused(`${key} was changed by someone else just now and is ${shown(result.setting.value)}.`);
        case "above_total":
        case "below_project": {
          const other = view.settings.find((s) => s.key === facts.beside);
          const beside = other ? `${other.key}, ${shown(other.running)} now` : "the other limit";
          return refused(result.error === "above_total"
            ? `One project's limit cannot be above the limit for all tasks (${beside}). Raise that one first, if the owner wants it.`
            : `The limit for all tasks cannot be below one project's (${beside}). Lower that one first, if the owner wants it.`);
        }
        case "persist_failed": return refused("config.json could not be written.");
      }
    },
  };
}
