import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config, CONFIG_PATH, type TomoConfig } from "../config.js";
import { EFFORT_LEVELS } from "../config/models.js";
import { DEFAULT_SUBSESSIONS, type SubsessionConfig } from "../config/subsessions.js";
import { PROACTIVE_DELIVERY_MODES } from "../config/turns.js";
import { parseBoolLike } from "../bool-like.js";
import { withConfigLockSync } from "../config-file.js";
import { backupConfigFile, modelChoices } from "../agent/model-switch.js";
import { readJsonObjectForRewriteSync, rewriteTargetSync, writeJsonAtomicSync } from "../fs-utils.js";
import { LOCALES } from "../i18n/locales.js";
import { log } from "../logger.js";
import { canonicalModelId, DEFAULT_MODEL, resolveModelName } from "../models.js";
import type { WebSetting, WebSettingKey, WebSettings, WebSettingSaveResult, WebSettingValue } from "../web/protocol.js";

/**
 * Everyday `config.json` keys the owner may change from the browser; never a
 * credential, the owner, an allowlist, a path or a sandbox boundary. `live`
 * keys update the running config; `restart` keys wait for a restart (the page
 * shows both values). A save names the value shown and is refused if it
 * changed on disk; written under the config lock, other keys untouched,
 * backed up, atomic. A key an environment variable sets cannot be changed.
 *
 * The `settings` tool (settings/tomo-settings.ts) offers the same list to
 * Tomo, so a new key is one it may change when the owner asks. A key that
 * spends more by itself, widens what a group sees, or hides something from
 * the owner gets `pageOnly`; when one value alone does, `pageOnlyValues`.
 */

interface SettingDef {
  key: WebSettingKey;
  apply: "live" | "restart";
  /** What it decides, for the model. */
  about: string;
  /** Changed on the page only, never by Tomo: why, said to the model. */
  pageOnly?: string;
  /** Values set on the page only, each with why. */
  pageOnlyValues?: Readonly<Record<string, string>>;
  /** What a save takes, said to the model, where the choices or the fallback's type do not say it. */
  takes?: string;
  /** The setting `conflict` judges it against. */
  beside?: WebSettingKey;
  /** The variable that overrides the file, when there is one. */
  env?: string;
  /** What the daemon uses when the file does not say (as config.ts does). */
  fallback: WebSettingValue;
  /** A value from the file or the page, as the daemon would read it; undefined: not acceptable. */
  parse(value: unknown): WebSettingValue | undefined;
  /** What the running daemon uses now. */
  running(cfg: TomoConfig): WebSettingValue;
  /** The choices a picker offers. */
  options?(): Array<{ value: string; label?: string }>;
  /** Saving the fallback removes the key (as `tomo config` does), so a later default change reaches it. */
  dropAtFallback?: true;
  /** The key's place in config.json when it is inside a section: [section, key]. */
  path?: readonly [string, string];
  /** A value in the file, where the start takes more than a save does. Default: `parse`. */
  read?(value: unknown): WebSettingValue | undefined;
  /** A live key whose file value the daemon does not run with (edited by hand since the start) is shown as waiting for a restart. */
  drifts?: true;
  /** Why `value` cannot stand beside what else the daemon runs with, or undefined. */
  conflict?(value: WebSettingValue, cfg: TomoConfig): "above_total" | "below_project" | undefined;
}

/** As config.ts reads a switch: true/false, or yes/no, on/off, 1/0. */
const bool = (value: unknown) => parseBoolLike(value);
const oneOf = <T extends string>(values: readonly T[]) => (value: unknown) => typeof value === "string" && (values as readonly string[]).includes(value) ? value as T : undefined;
const nullable = (parse: (value: unknown) => WebSettingValue | undefined) => (value: unknown) => value === null ? null : parse(value);

/** A section of config.json (`subsessions: { … }`); empty when the file has none, or something else there. */
const section = (file: Record<string, unknown>, name: string): Record<string, unknown> => {
  const held = file[name];
  return held !== null && typeof held === "object" && !Array.isArray(held) ? held as Record<string, unknown> : {};
};

/** The most a task limit may be set to here (the file may hold more). */
const TASK_LIMIT_MAX = 99;
type TaskLimit = "maxRunning" | "maxOpen" | "maxRunningPerProject" | "maxOpenPerProject";
/** A number of tasks in the file, as config/subsessions.ts reads one: positive, a fraction cut. */
const taskCountInFile = (value: unknown): number | undefined => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};
/** A number of tasks sent to be saved: a whole number, nothing rounded for the sender. */
const taskCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= TASK_LIMIT_MAX ? value : undefined;
/**
 * A limit on background tasks (`subsessions.<field>`), live: the scheduler
 * and task_spawn read the running config each time. `total`: the limit for
 * all tasks this one-project limit may not pass; `project`: the reverse.
 * Judged against what the daemon runs with, since that is what the saved
 * value takes effect beside; a file edited by hand since shows as waiting.
 */
function taskLimit(key: WebSettingKey, field: TaskLimit, bound: { total: TaskLimit } | { project: TaskLimit }, beside: WebSettingKey, about: string): SettingDef {
  const other = (cfg: TomoConfig) => (cfg.subsessions as SubsessionConfig)["total" in bound ? bound.total : bound.project];
  return {
    key, apply: "live", about, takes: `a whole number from 1 to ${TASK_LIMIT_MAX}`, beside, fallback: DEFAULT_SUBSESSIONS[field], path: ["subsessions", field], parse: taskCount, read: taskCountInFile, drifts: true,
    running: (cfg) => (cfg.subsessions as SubsessionConfig)[field],
    conflict: (value, cfg) => {
      if ("total" in bound) return (value as number) > other(cfg) ? "above_total" : undefined;
      return (value as number) < other(cfg) ? "below_project" : undefined;
    },
  };
}

/** Built on first use: a test that mocks config.js need not know these lists. */
let defs: readonly SettingDef[] | undefined;
const settingDefs = (): readonly SettingDef[] => defs ??= [
  { key: "proactiveDelivery", apply: "live", about: "where messages Tomo starts go: the owner's chat, the app with a ping in the chat, or the app only", pageOnlyValues: { "app-only": "messages Tomo starts would no longer reach the owner's chat" }, env: "TOMO_PROACTIVE_DELIVERY", fallback: "chat", dropAtFallback: true,
    parse: oneOf(PROACTIVE_DELIVERY_MODES), running: (cfg) => cfg.proactiveDelivery, options: () => PROACTIVE_DELIVERY_MODES.map((value) => ({ value })) },
  { key: "model", apply: "restart", about: "the model every conversation uses by default", pageOnly: "it decides what each turn costs; /model in a chat changes that one conversation", env: "CLAUDE_MODEL", fallback: DEFAULT_MODEL,
    // A name as /model takes it (an alias or a Claude model id), kept as its full id.
    parse: (value) => typeof value === "string" && value.trim() ? (() => { const id = resolveModelName(value.trim()); return id ? canonicalModelId(id) : undefined; })() : undefined,
    running: (cfg) => canonicalModelId(cfg.model), options: () => modelChoices().map((choice) => ({ value: choice.id, label: choice.label })) },
  { key: "effort", apply: "restart", about: "how hard the model thinks", pageOnly: "it decides what each turn costs", fallback: null, dropAtFallback: true,
    parse: nullable(oneOf(EFFORT_LEVELS)), running: (cfg) => cfg.effort, options: () => EFFORT_LEVELS.map((value) => ({ value })) },
  { key: "locale", apply: "restart", about: "the language of Tomo's fixed texts", env: "TOMO_LOCALE", fallback: null, dropAtFallback: true,
    parse: nullable(oneOf(LOCALES)), running: (cfg) => cfg.locale, options: () => LOCALES.map((value) => ({ value })) },
  { key: "showThinking", apply: "restart", about: "send the model's thinking to chats too", pageOnly: "groups would read it as well", env: "TOMO_SHOW_THINKING", fallback: false, parse: bool, running: (cfg) => cfg.showThinking },
  { key: "steering", apply: "restart", about: "a message sent while Tomo works reaches the running turn", env: "TOMO_STEERING", fallback: true, parse: bool, running: (cfg) => cfg.steering },
  { key: "notifyOwnerOnSuppressedErrors", apply: "live", about: "tell the owner of failures kept out of a chat", pageOnly: "off, the owner no longer hears of failures", env: "TOMO_NOTIFY_OWNER_ON_SUPPRESSED_ERRORS", fallback: true, parse: bool,
    running: (cfg) => cfg.notifyOwnerOnSuppressedErrors },
  { key: "continuity", apply: "restart", about: "periodic heartbeats: turns nobody asked for", pageOnly: "it spends on turns nobody asked for", env: "TOMO_CONTINUITY", fallback: false, parse: bool, running: (cfg) => cfg.continuity },
  { key: "city", apply: "restart", about: "the city for the weather", takes: "a city's name, at most 80 characters", env: "TOMO_CITY", fallback: null, dropAtFallback: true,
    parse: nullable((value) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= 80 && ![...value].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f) ? value.trim() : undefined),
    running: (cfg) => cfg.city },
  taskLimit("tasksRunning", "maxRunning", { project: "maxRunningPerProject" }, "tasksRunningPerProject", "background tasks (sub-sessions) working at once"),
  taskLimit("tasksOpen", "maxOpen", { project: "maxOpenPerProject" }, "tasksOpenPerProject", "background tasks not finished yet, queued and waiting ones too"),
  taskLimit("tasksRunningPerProject", "maxRunningPerProject", { total: "maxRunning" }, "tasksRunning", "how many of one project's tasks work at once"),
  taskLimit("tasksOpenPerProject", "maxOpenPerProject", { total: "maxOpen" }, "tasksOpen", "how many unfinished tasks one project holds"),
];

/** The value on disk, or what the daemon uses when the file does not say. */
function fileValue(def: SettingDef, file: Record<string, unknown>): WebSettingValue {
  const [holder, name] = def.path ? [section(file, def.path[0]), def.path[1]] : [file, def.key];
  if (!Object.hasOwn(holder, name)) return def.fallback;
  const parsed = (def.read ?? def.parse)(holder[name]);
  // A value the start would refuse: shown as the fallback; saving replaces it.
  return parsed === undefined ? def.fallback : parsed;
}

export interface SettingFacts { about: string; takes: string; pageOnly?: string; pageOnlyValues?: Record<string, string>; beside?: WebSettingKey }

/** What the page says in its own words, for the model. */
export function settingFacts(key: WebSettingKey): SettingFacts {
  const def = settingDefs().find((d) => d.key === key)!;
  const takes = def.takes ?? (def.options ? def.options().filter((o) => def.pageOnlyValues?.[o.value] === undefined).map((o) => JSON.stringify(o.value)).join(", ") : "true, false");
  return {
    about: def.about, takes: def.parse(null) === null ? `${takes}, or null (not set)` : takes,
    ...(def.pageOnly !== undefined ? { pageOnly: def.pageOnly } : {}), ...(def.pageOnlyValues ? { pageOnlyValues: { ...def.pageOnlyValues } } : {}), ...(def.beside ? { beside: def.beside } : {}),
  };
}

const same = (a: WebSettingValue, b: WebSettingValue) => a === b;

export interface WebSettingsAccess {
  view(): WebSettings;
  save(key: WebSettingKey, value: WebSettingValue, from: WebSettingValue): WebSettingSaveResult;
}

export interface WebSettingsDeps {
  /** Default: the daemon's live config. */
  config?: TomoConfig;
  /** Default: ~/.tomo/config.json. */
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Copy config.json aside before it is rewritten (default: the backup /model uses). */
  backup?: () => void;
  /** A live key just took effect in the running config. */
  applied?: (key: WebSettingKey) => void;
}

export function createWebSettings(deps: WebSettingsDeps = {}): WebSettingsAccess {
  const cfg = () => deps.config ?? config;
  const configPath = () => deps.configPath ?? CONFIG_PATH;
  const env = deps.env ?? process.env;
  const overridden = (def: SettingDef) => !!def.env && !!env[def.env]?.trim();
  const shown = (def: SettingDef, file: Record<string, unknown>): WebSetting => {
    const running = def.running(cfg());
    // An environment variable wins over the file: what is in force is what the daemon runs with.
    const value = overridden(def) ? running : fileValue(def, file);
    return {
      key: def.key, value, running, apply: def.apply,
      ...(overridden(def) ? { env: def.env! } : {}),
      // A restart key whose file value is not what the daemon started with.
      pending: (def.apply === "restart" || !!def.drifts) && !overridden(def) && !same(value, running),
      ...(def.options ? { options: def.options() } : {}),
    };
  };
  return {
    view() {
      let file: Record<string, unknown>;
      try { file = readJsonObjectForRewriteSync(configPath()); } catch { return { ok: false, error: "config_unreadable" }; }
      return { ok: true, settings: settingDefs().map((def) => shown(def, file)) };
    },
    save(key, requested, from) {
      const def = settingDefs().find((d) => d.key === key);
      if (!def) return { ok: false, error: "invalid" };
      if (overridden(def)) return { ok: false, error: "env_override", env: def.env };
      const value = def.parse(requested);
      if (value === undefined) return { ok: false, error: "invalid" };
      let outcome: WebSettingSaveResult | undefined;
      const path = configPath();
      try {
        mkdirSync(dirname(path), { recursive: true });
        withConfigLockSync(path, () => {
          const file = readJsonObjectForRewriteSync(path);
          if (!same(fileValue(def, file), from)) { outcome = { ok: false, error: "changed", setting: shown(def, file) }; return; }
          const conflict = def.conflict?.(value, cfg());
          if (conflict) { outcome = { ok: false, error: conflict }; return; }
          const holder = def.path ? (file[def.path[0]] = section(file, def.path[0])) : file;
          const name = def.path?.[1] ?? def.key;
          if (def.dropAtFallback && same(value, def.fallback)) delete holder[name];
          else holder[name] = value;
          (deps.backup ?? backupConfigFile)();
          writeJsonAtomicSync(rewriteTargetSync(path), file, { mode: 0o600 });
          if (def.apply === "live") {
            const running = cfg() as unknown as Record<string, unknown>;
            (def.path ? running[def.path[0]] as Record<string, unknown> : running)[name] = value ?? def.fallback;
          }
          outcome = { ok: true, setting: shown(def, file) };
        });
      } catch (err) {
        log.error({ err, key }, "Failed to save a setting");
        return { ok: false, error: "persist_failed" };
      }
      if (outcome?.ok) {
        log.info({ key }, "Setting changed");
        if (def.apply === "live") deps.applied?.(key);
      }
      return outcome!;
    },
  };
}
