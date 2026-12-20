import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { config, CONFIG_PATH, EFFORT_LEVELS, PROACTIVE_DELIVERY_MODES, type TomoConfig } from "../config.js";
import { parseBoolLike } from "../bool-like.js";
import { withConfigLockSync } from "../config-file.js";
import { backupConfigFile, modelChoices } from "../agent/model-switch.js";
import { writeJsonAtomicSync } from "../fs-utils.js";
import { LOCALES } from "../i18n/locales.js";
import { log } from "../logger.js";
import { canonicalModelId, DEFAULT_MODEL, resolveModelName } from "../models.js";
import type { WebSetting, WebSettingKey, WebSettings, WebSettingSaveResult, WebSettingValue } from "../web/protocol.js";

/**
 * The Study's Settings: the everyday `config.json` keys the owner may change
 * from the browser, one at a time. Never a credential, the owner, a channel's
 * allowlist, a path or a sandbox boundary: those stay with `tomo config` and
 * the file, and group permissions and MCP servers have pages of their own.
 *
 * Each key says how it takes effect. `live`: the running daemon reads it on
 * every use, so the live config object is updated with the file. `restart`:
 * read once at start (or baked into a running SDK process), so the page says
 * a restart applies it and offers one; until then the daemon keeps what it
 * started with, and the page shows both.
 *
 * A save names the value the page showed (`from`): a key that changed on
 * disk since (another tab, `tomo config`, an edit by hand) is refused, not
 * merged. The write holds the shared config lock from read to write, keeps
 * every other key as it is on disk, backs the file up first, and is atomic.
 * A key an environment variable sets cannot be changed here: the variable
 * would win.
 */

interface SettingDef {
  key: WebSettingKey;
  apply: "live" | "restart";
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
}

/** As config.ts reads a switch: true/false, or yes/no, on/off, 1/0. */
const bool = (value: unknown) => parseBoolLike(value);
const oneOf = <T extends string>(values: readonly T[]) => (value: unknown) => typeof value === "string" && (values as readonly string[]).includes(value) ? value as T : undefined;
const nullable = (parse: (value: unknown) => WebSettingValue | undefined) => (value: unknown) => value === null ? null : parse(value);

/** Built on first use: a test that mocks config.js need not know these lists. */
let defs: readonly SettingDef[] | undefined;
const settingDefs = (): readonly SettingDef[] => defs ??= [
  { key: "proactiveDelivery", apply: "live", env: "TOMO_PROACTIVE_DELIVERY", fallback: "chat", dropAtFallback: true,
    parse: oneOf(PROACTIVE_DELIVERY_MODES), running: (cfg) => cfg.proactiveDelivery, options: () => PROACTIVE_DELIVERY_MODES.map((value) => ({ value })) },
  { key: "model", apply: "restart", env: "CLAUDE_MODEL", fallback: DEFAULT_MODEL,
    // A name as /model takes it (an alias or a Claude model id), kept as its full id.
    parse: (value) => typeof value === "string" && value.trim() ? (() => { const id = resolveModelName(value.trim()); return id ? canonicalModelId(id) : undefined; })() : undefined,
    running: (cfg) => canonicalModelId(cfg.model), options: () => modelChoices().map((choice) => ({ value: choice.id, label: choice.label })) },
  { key: "effort", apply: "restart", fallback: null, dropAtFallback: true,
    parse: nullable(oneOf(EFFORT_LEVELS)), running: (cfg) => cfg.effort, options: () => EFFORT_LEVELS.map((value) => ({ value })) },
  { key: "locale", apply: "restart", env: "TOMO_LOCALE", fallback: null, dropAtFallback: true,
    parse: nullable(oneOf(LOCALES)), running: (cfg) => cfg.locale, options: () => LOCALES.map((value) => ({ value })) },
  { key: "showThinking", apply: "restart", env: "TOMO_SHOW_THINKING", fallback: false, parse: bool, running: (cfg) => cfg.showThinking },
  { key: "steering", apply: "restart", env: "TOMO_STEERING", fallback: true, parse: bool, running: (cfg) => cfg.steering },
  { key: "notifyOwnerOnSuppressedErrors", apply: "live", env: "TOMO_NOTIFY_OWNER_ON_SUPPRESSED_ERRORS", fallback: true, parse: bool,
    running: (cfg) => cfg.notifyOwnerOnSuppressedErrors },
  { key: "continuity", apply: "restart", env: "TOMO_CONTINUITY", fallback: false, parse: bool, running: (cfg) => cfg.continuity },
  { key: "city", apply: "restart", env: "TOMO_CITY", fallback: null, dropAtFallback: true,
    parse: nullable((value) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= 80 && ![...value].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f) ? value.trim() : undefined),
    running: (cfg) => cfg.city },
];

/** The value on disk, or what the daemon uses when the file does not say. */
function fileValue(def: SettingDef, file: Record<string, unknown>): WebSettingValue {
  if (!Object.hasOwn(file, def.key)) return def.fallback;
  const parsed = def.parse(file[def.key]);
  // A value the start would refuse: shown as the fallback; saving replaces it.
  return parsed === undefined ? def.fallback : parsed;
}

const same = (a: WebSettingValue, b: WebSettingValue) => a === b;

/**
 * config.json as it is on disk; {} only when there is none. A symlink whose
 * target is gone throws rather than reading as empty, so a save never
 * replaces the file with a near-empty one.
 */
function readConfig(path: string): Record<string, unknown> {
  try { lstatSync(path); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("config.json is not a JSON object");
  return parsed as Record<string, unknown>;
}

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
      pending: def.apply === "restart" && !overridden(def) && !same(value, running),
      ...(def.options ? { options: def.options() } : {}),
    };
  };
  return {
    view() {
      let file: Record<string, unknown>;
      try { file = readConfig(configPath()); } catch { return { ok: false, error: "config_unreadable" }; }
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
          const file = readConfig(path);
          if (!same(fileValue(def, file), from)) { outcome = { ok: false, error: "changed", setting: shown(def, file) }; return; }
          if (def.dropAtFallback && same(value, def.fallback)) delete file[def.key];
          else file[def.key] = value;
          (deps.backup ?? backupConfigFile)();
          // Through a config.json symlink to the file it names: the rename would otherwise put a plain file where the link was.
          writeJsonAtomicSync(lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync(path) : path, file, { mode: 0o600 });
          if (def.apply === "live") (cfg() as unknown as Record<string, unknown>)[def.key] = value ?? def.fallback;
          outcome = { ok: true, setting: shown(def, file) };
        });
      } catch (err) {
        log.error({ err, key }, "Failed to save a setting from the web");
        return { ok: false, error: "persist_failed" };
      }
      if (outcome?.ok) log.info({ key }, "Setting changed from the web");
      return outcome!;
    },
  };
}
