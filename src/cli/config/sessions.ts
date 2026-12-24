import * as p from "@clack/prompts";
import { SessionStore } from "../../sessions/store.js";
import type { SessionEntry } from "../../sessions/types.js";
import { loadConfig, saveConfig, modelLabel, SESSIONS_DIR, SDK_SESSIONS_DIR } from "./shared.js";
import { promptForModel } from "./model-picker.js";
import { errorMessage } from "../../error-text.js";

/** `sessionModelOverrides` as the menu edits it: session key → model. */
type ModelOverrides = Record<string, string>;

export async function configSessions(): Promise<void> {
  const store = new SessionStore(SESSIONS_DIR, 0, SDK_SESSIONS_DIR, { cleanup: false });
  const entries = store.listAllSessions().filter((e) => e.unlinkedAt === null);
  const cfg = loadConfig();
  const overrides = (cfg.sessionModelOverrides ?? {}) as ModelOverrides;

  if (entries.length === 0) {
    p.log.info("No active sessions.");
    return;
  }

  for (;;) {
    const choice = await p.select({ message: "Sessions", options: sessionOptions(entries, overrides) });
    if (p.isCancel(choice) || choice === "back") break;

    const key = choice as string;
    const entry = entries.find((e) => e.channelKey === key);
    if (!entry) continue;

    const currentModel = overrides[key];
    p.log.info(sessionDetails(entry, currentModel));

    const action = await p.select({
      message: `Configure ${key}`,
      options: [
        { value: "model", label: "Set model override", hint: currentModel ? modelLabel(currentModel) : "using default" },
        { value: "clear-model", label: "Clear model override" },
        { value: "clear-session", label: "Clear session (start fresh)" },
        { value: "back", label: "Back" },
      ],
    });
    if (p.isCancel(action) || action === "back") continue;

    if (action === "model") await setModelOverride(cfg, overrides, key, currentModel);
    if (action === "clear-model") {
      delete overrides[key];
      cfg.sessionModelOverrides = overrides;
      saveConfig(cfg);
      p.log.success(`Model override cleared for ${key}`);
    }
    if (action === "clear-session") await clearSession(store, cfg, overrides, key);
  }
}

function sessionOptions(entries: readonly SessionEntry[], overrides: ModelOverrides): Array<{ value: string; label: string; hint?: string }> {
  const options: Array<{ value: string; label: string; hint?: string }> = entries.map((e) => {
    const model = overrides[e.channelKey];
    const hint = model ? `model: ${modelLabel(model)}` : `queries: ${e.stats?.totalQueries ?? 0}`;
    return { value: e.channelKey, label: e.channelKey, hint };
  });
  options.push({ value: "back", label: "Back" });
  return options;
}

function sessionDetails(entry: SessionEntry, currentModel: string | undefined): string {
  const s = entry.stats;
  const pct = s && s.contextMax > 0 ? Math.round((s.contextUsed / s.contextMax) * 100) : 0;
  return [
    `Session: ${entry.channelKey}`,
    `  SDK ID:   ${entry.sdkSessionId}`,
    `  Queries:  ${s?.totalQueries ?? 0}`,
    `  Cost:     $${(s?.totalCostUsd ?? 0).toFixed(4)}`,
    `  Context:  ${s?.contextUsed ?? 0}/${s?.contextMax ?? 0} (${pct}%)`,
    `  Model:    ${currentModel ? modelLabel(currentModel) : "(default)"}`,
  ].join("\n");
}

async function setModelOverride(cfg: Record<string, unknown>, overrides: ModelOverrides, key: string, currentModel: string | undefined): Promise<void> {
  const model = await promptForModel("Select model for this session", currentModel);
  if (!model) return;
  overrides[key] = model;
  cfg.sessionModelOverrides = overrides;
  saveConfig(cfg);
  p.log.success(`Model for ${key} set to ${modelLabel(model)}`);
}

async function clearSession(store: SessionStore, cfg: Record<string, unknown>, overrides: ModelOverrides, key: string): Promise<void> {
  const confirm = await p.confirm({ message: `Clear session "${key}"? This will start a new conversation.` });
  if (p.isCancel(confirm) || !confirm) return;
  // Save first: saveConfig refuses when config.json cannot be parsed, and
  // clearing the SDK session cannot be undone, so clearing first could
  // retire the conversation and then abort, leaving the override behind.
  delete overrides[key];
  cfg.sessionModelOverrides = overrides;
  saveConfig(cfg);
  // The config is already saved, so that is the truthful state to report
  // whatever happens next. clearSdkSessionId can refuse when the session
  // registry itself is unreadable; that must not take the menu down with
  // a stack trace, and the override removal genuinely did land.
  try {
    store.clearSdkSessionId(key);
    p.log.success(`Session "${key}" cleared`);
  } catch (err) {
    p.log.error(
      "Model override removed, but the session could not be cleared: " +
      `${errorMessage(err)}`,
    );
    process.exitCode = 1;
  }
}
