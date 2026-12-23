import * as p from "@clack/prompts";
import { MAX_SUBSCRIPTION_PROFILES, anthropicAuthLabel, parseAnthropicAuthConfig } from "../../auth.js";
import { SDK_SESSIONS_DIR, loadConfig, saveConfig } from "./shared.js";

interface RawAuthConfig {
  method?: string;
  apiKey?: string;
  profiles?: unknown;
}

type TomoConfig = ReturnType<typeof loadConfig>;

export async function configAnthropicAuth(): Promise<void> {
  const cfg = loadConfig();
  const current = (cfg.auth ?? null) as RawAuthConfig | null;
  const resolved = parseAnthropicAuthConfig(current);
  const configuredApiKey = String(current?.apiKey ?? "").trim();

  p.log.info(authSummary(resolved, configuredApiKey));

  const action = await p.select({
    message: "Anthropic authentication",
    options: [
      {
        value: "subscription",
        label: "Claude subscription",
        hint: resolved.method === "subscription" ? "current" : "use Claude Code login",
      },
      {
        value: "profiles",
        label: "Several Claude subscriptions (experimental)",
        hint: "one local Claude Code sign-in per account, assigned per conversation",
      },
      {
        value: "api-key",
        label: "Anthropic API key",
        hint: resolved.method === "api-key" ? "current" : "pay-as-you-go API billing",
      },
      { value: "back", label: "Back" },
    ],
  });

  if (p.isCancel(action) || action === "back") return;
  if (action === "profiles") return configProfiles(cfg, current);
  if (action === "subscription") {
    cfg.auth = { method: "subscription" };
    saveConfig(cfg);
    p.log.success("Claude subscription authentication saved");
    if (process.env.ANTHROPIC_API_KEY?.trim()) {
      p.log.warn("ANTHROPIC_API_KEY is set and overrides config.json until it is unset.");
    }
    return;
  }
  await configApiKey(cfg, configuredApiKey);
}

/** The method in use, where its key comes from, and whether one is stored. */
function authSummary(resolved: ReturnType<typeof parseAnthropicAuthConfig>, configuredApiKey: string): string {
  const source = resolved.apiKeySource === "environment" ? "ANTHROPIC_API_KEY" : resolved.apiKeySource === "config" ? "config.json" : "Claude Code login";
  return [
    `Method: ${anthropicAuthLabel(resolved.method)}`,
    `Source: ${source}`,
    `Stored API key: ${configuredApiKey ? "(set)" : "(none)"}`,
  ].join("\n");
}

/** Several subscriptions: how many, each one's Claude Code folder, then the history shared and the experiment turned on. */
async function configProfiles(cfg: TomoConfig, current: RawAuthConfig | null): Promise<void> {
  const existing = parseAnthropicAuthConfig({ ...current, method: "subscription", profiles: current?.profiles }, {}).profiles;
  const count = await p.text({
    message: `How many Claude accounts? (2 to ${MAX_SUBSCRIPTION_PROFILES})`,
    defaultValue: String(existing?.length ?? 2),
    validate: (v) => { const n = Number(v); return Number.isInteger(n) && n >= 2 && n <= MAX_SUBSCRIPTION_PROFILES ? undefined : `Enter a whole number from 2 to ${MAX_SUBSCRIPTION_PROFILES}`; },
  });
  if (p.isCancel(count)) return;
  const profiles = [];
  for (let i = 0; i < Number(count); i++) {
    const name = existing?.[i]?.name ?? `account${i + 1}`;
    const configDir = await p.text({
      message: `Claude Code directory for "${name}"`,
      defaultValue: existing?.[i]?.configDir ?? `~/.claude-tomo-${name}`,
    });
    if (p.isCancel(configDir)) return;
    profiles.push({ name, configDir });
  }

  const saved = { method: "subscription", profiles };
  const checked = parseAnthropicAuthConfig(saved, {});
  if (!checked.profiles) {
    p.log.warn(checked.error ?? "Choose different Claude Code directories.");
    return;
  }
  const { prepareProfileHistory } = await import("./profile-history.js");
  await prepareProfileHistory(checked.profiles, SDK_SESSIONS_DIR);
  cfg.auth = saved;
  // Choosing this menu entry is the explicit opt-in to the experiment. Failover stays off.
  cfg.experimental = { ...(typeof cfg.experimental === "object" && cfg.experimental ? cfg.experimental : {}), subscriptionProfiles: true };
  saveConfig(cfg);
  for (const account of checked.profiles) p.log.info(`Sign in with tomo login --profile "${account.name}"`);
  p.log.success("Claude profiles saved (experimental.subscriptionProfiles is on). Restart Tomo after signing in to every profile.");
  if (process.env.ANTHROPIC_API_KEY?.trim()) p.log.warn("ANTHROPIC_API_KEY overrides subscription routing until it is unset.");
}

/** An API key, required unless one is stored (a blank answer keeps it). */
async function configApiKey(cfg: TomoConfig, configuredApiKey: string): Promise<void> {
  const apiKey = await p.password({
    message: configuredApiKey
      ? "Anthropic API key (leave blank to keep existing)"
      : "Anthropic API key",
    validate: (value) => {
      if (!String(value ?? "").trim() && !configuredApiKey) return "API key is required.";
      return undefined;
    },
  });
  if (p.isCancel(apiKey)) return;

  cfg.auth = {
    method: "api-key",
    apiKey: String(apiKey).trim() || configuredApiKey,
  };
  saveConfig(cfg);
  p.log.success("Anthropic API key authentication saved. Restart Tomo to use it.");
}
