import * as p from "@clack/prompts";
import { anthropicAuthLabel, parseAnthropicAuthConfig } from "../../auth.js";
import { SDK_SESSIONS_DIR, loadConfig, saveConfig } from "./shared.js";

interface RawAuthConfig {
  method?: string;
  apiKey?: string;
  profiles?: unknown;
}

export async function configAnthropicAuth(): Promise<void> {
  const cfg = loadConfig();
  const current = (cfg.auth ?? null) as RawAuthConfig | null;
  const resolved = parseAnthropicAuthConfig(current);
  const configuredApiKey = String(current?.apiKey ?? "").trim();

  p.log.info([
    `Method: ${anthropicAuthLabel(resolved.method)}`,
    `Source: ${resolved.apiKeySource === "environment" ? "ANTHROPIC_API_KEY" : resolved.apiKeySource === "config" ? "config.json" : "Claude Code login"}`,
    `Stored API key: ${configuredApiKey ? "(set)" : "(none)"}`,
  ].join("\n"));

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
        label: "Two Claude subscriptions",
        hint: "use two local Claude Code sign-ins in priority order",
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

  if (action === "profiles") {
    const existing = parseAnthropicAuthConfig({ ...current, method: "subscription" }, {}).profiles;
    const profiles = [];
    for (const [i, name] of ["primary", "secondary"].entries()) {
      const configDir = await p.text({
        message: `Claude Code directory for the ${name} account`,
        defaultValue: existing?.[i].configDir ?? `~/.claude-tomo-${name}`,
      });
      if (p.isCancel(configDir)) return;
      profiles.push({ name: existing?.[i].name ?? name, configDir });
    }

    const saved = { method: "subscription", profiles };
    const checked = parseAnthropicAuthConfig(saved, {});
    if (!checked.profiles) {
      p.log.warn(checked.error ?? "Choose two different Claude Code directories.");
      return;
    }
    const { prepareProfileHistory } = await import("./profile-history.js");
    await prepareProfileHistory(checked.profiles, SDK_SESSIONS_DIR);
    cfg.auth = saved;
    saveConfig(cfg);
    for (const account of checked.profiles) p.log.info(`Sign in with tomo login --profile "${account.name}"`);
    p.log.success("Claude profiles saved. Restart Tomo after signing in to both profiles.");
    if (process.env.ANTHROPIC_API_KEY?.trim()) p.log.warn("ANTHROPIC_API_KEY overrides subscription routing until it is unset.");
    return;
  }

  if (action === "subscription") {
    cfg.auth = { method: "subscription" };
    saveConfig(cfg);
    p.log.success("Claude subscription authentication saved");
    if (process.env.ANTHROPIC_API_KEY?.trim()) {
      p.log.warn("ANTHROPIC_API_KEY is set and overrides config.json until it is unset.");
    }
    return;
  }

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
