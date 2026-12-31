import { log } from "../logger.js";
import { slightQuote, unsaidQuote, type OwnerWords } from "../sessions/owner-said.js";
import type { WebSetting, WebSettingKey, WebSettingValue } from "../web/protocol.js";
import { settingFacts, type WebSettingsAccess } from "./web-settings.js";

/**
 * The Study's Settings as Tomo reads and changes them for the owner (the
 * `settings` tool): the page's own list, checks and save. What is `pageOnly`
 * is shown and never set. Who may ask is the tool's to judge
 * (mcp/settings-tools.ts); that the owner's words are theirs is checked here.
 */
export interface TomoSettingsDeps {
  settings: WebSettingsAccess;
  /** What the owner themselves wrote in the conversation `key` from the transcript seq `since` on. Throws when it cannot be read. */
  ownerSaid(key: string, since: number): OwnerWords[];
  /** Why nothing the daemon runs uses the setting now, or undefined. */
  unused(key: WebSettingKey): string | undefined;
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
  /** Why nothing uses it now. */
  unused?: string;
  /** Why the owner alone changes it. */
  page_only?: string;
  /** Values the owner alone sets, each with why. */
  page_only_values?: Record<string, string>;
}

/** The owner asking for a change. */
interface OwnersAsk {
  /** The conversation. */
  in: string;
  /** The transcript seq of the message that started the turn. */
  since: number;
  /** Their words. */
  quote: readonly string[];
}

type SettingsList = { ok: true; settings: ListedSetting[] } | { ok: false; error: string };
type SettingChange =
  | { ok: true; key: WebSettingKey; from: WebSettingValue; to: WebSettingValue; in_force: boolean; unused?: string }
  | { ok: false; error: string };

export interface TomoSettings {
  list(): SettingsList;
  /** Change one setting because the owner asked for it. */
  change(asked: OwnersAsk, key: string, value: WebSettingValue): SettingChange;
}

const UNREADABLE = "config.json could not be read, so the settings are not known.";
const shown = (value: WebSettingValue) => JSON.stringify(value);

function listed(setting: WebSetting, unused: string | undefined): ListedSetting {
  const facts = settingFacts(setting.key);
  return {
    key: setting.key, about: facts.about, value: setting.value, takes: facts.takes, applies: setting.apply === "live" ? "at once" : "after a restart",
    ...(setting.pending ? { running: setting.running } : {}),
    ...(setting.env ? { set_by_env: setting.env } : {}),
    ...(unused !== undefined ? { unused } : {}),
    ...(facts.pageOnlyValues ? { page_only_values: facts.pageOnlyValues } : {}),
    ...(facts.pageOnly !== undefined ? { page_only: facts.pageOnly } : {}),
  };
}

export function createTomoSettings(deps: TomoSettingsDeps): TomoSettings {
  const refused = (error: string): SettingChange => ({ ok: false, error: `${error} Nothing was changed.` });

  /** Why the quotes do not stand for the owner asking, or undefined. */
  const unasked = ({ in: from, since, quote }: OwnersAsk): string | undefined => {
    if (quote.length === 0) return "A setting is changed only when the owner asks for it: `quote` their own words asking, verbatim from this turn.";
    let said: OwnerWords[];
    try { said = deps.ownerSaid(from, since); } catch (err) {
      log.warn({ err, from }, "Could not read what the owner wrote; their words could not be checked");
      return "The owner's messages here could not be read, so the quote could not be checked.";
    }
    const missing = unsaidQuote(said, quote);
    if (missing !== undefined) return `A quote is the owner's own words, verbatim, from the message that started this turn or one they sent since, and "${missing.length > 80 ? `${missing.slice(0, 80)}…` : missing}" is in none of them.`;
    const slight = slightQuote(said, quote);
    return slight === undefined ? undefined : `"${slight}" is too short to say what the owner asked for: quote more of their message, or all of it.`;
  };

  return {
    list() {
      const view = deps.settings.view();
      return view.ok ? { ok: true, settings: view.settings.map((s) => listed(s, deps.unused(s.key))) } : { ok: false, error: UNREADABLE };
    },
    change(asked, key, value) {
      const view = deps.settings.view();
      if (!view.ok) return refused(UNREADABLE);
      const setting = view.settings.find((s) => s.key === key);
      if (!setting) return refused(`There is no setting "${key}". They are: ${view.settings.map((s) => s.key).join(", ")}.`);
      const facts = settingFacts(setting.key);
      if (facts.pageOnly !== undefined) return refused(`${key} is the owner's to change, in the web UI (Study, Config, Settings): ${facts.pageOnly}.`);
      const ownersValue = typeof value === "string" ? facts.pageOnlyValues?.[value] : undefined;
      if (ownersValue !== undefined) return refused(`${key} set to ${shown(value)} is the owner's to choose, in the web UI (Study, Config, Settings): ${ownersValue}.`);
      const why = unasked(asked);
      if (why !== undefined) return refused(why);
      const result = deps.settings.save(setting.key, value, setting.value);
      if (result.ok) {
        deps.changed();
        const now = result.setting;
        const unused = deps.unused(now.key);
        return { ok: true, key: now.key, from: setting.value, to: now.value, in_force: now.value === now.running, ...(unused !== undefined ? { unused } : {}) };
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
