import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { isRecord } from "./is-record.js";

export const ANTHROPIC_AUTH_METHODS = ["subscription", "api-key"] as const;

export type AnthropicAuthMethod = typeof ANTHROPIC_AUTH_METHODS[number];
export type AnthropicApiKeySource = "environment" | "config" | null;

const profile = z.object({
  name: z.string().trim().min(1).max(32).regex(/^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u),
  configDir: z.string().trim().min(1)
    .refine((p) => Array.from(p).every((c) => c.charCodeAt(0) >= 32) && (p.startsWith("~/") || isAbsolute(p)), "expected an absolute path or ~/path")
    .transform((p) => resolve(p.startsWith("~/") ? join(homedir(), p.slice(2)) : p)),
}).strict();

export const MAX_SUBSCRIPTION_PROFILES = 8;

const profileList = z.array(profile).min(2).max(MAX_SUBSCRIPTION_PROFILES).refine((list) =>
  new Set(list.map((p) => p.name)).size === list.length && new Set(list.map((p) => p.configDir)).size === list.length,
"profiles need different names and directories");

export type SubscriptionProfiles = z.infer<typeof profileList>;

export interface AnthropicAuthConfig {
  method: AnthropicAuthMethod;
  apiKey: string | null;
  apiKeySource: AnthropicApiKeySource;
  error: string | null;
  profiles?: SubscriptionProfiles;
}

interface RawAnthropicAuthConfig {
  method?: unknown;
  apiKey?: unknown;
  profiles?: unknown;
}

/**
 * Resolve Anthropic authentication without throwing during module import.
 * ANTHROPIC_API_KEY remains the highest-precedence, backwards-compatible path;
 * otherwise ~/.tomo/config.json may select subscription or store an API key.
 * Invalid/incomplete file config is reported by assertAuthConfigured at daemon
 * startup so commands such as `tomo config` remain available to repair it.
 */
export function parseAnthropicAuthConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): AnthropicAuthConfig {
  const configured = isRecord(raw) ? raw as RawAnthropicAuthConfig : {};
  const envApiKey = cleanString(env.ANTHROPIC_API_KEY);
  const configuredApiKey = cleanString(configured.apiKey);

  if (envApiKey) {
    return {
      method: "api-key",
      apiKey: envApiKey,
      apiKeySource: "environment",
      error: null,
    };
  }

  const rawMethod = cleanString(configured.method);
  if (rawMethod && !isAnthropicAuthMethod(rawMethod)) {
    return {
      method: "subscription",
      apiKey: configuredApiKey,
      apiKeySource: configuredApiKey ? "config" : null,
      error: `Invalid Anthropic auth method "${rawMethod}". Run 'tomo config' and choose Claude subscription or API key.`,
    };
  }

  const method = rawMethod as AnthropicAuthMethod | null
    ?? (configuredApiKey ? "api-key" : "subscription");
  const error = method === "api-key" && !configuredApiKey
    ? "Anthropic API key authentication is selected, but no API key is configured. Run 'tomo config' or set ANTHROPIC_API_KEY."
    : null;

  if (method === "subscription" && configured.profiles !== undefined) {
    const list = profileList.safeParse(configured.profiles);
    return {
      method, apiKey: null, apiKeySource: null,
      ...(list.success
        ? { profiles: list.data, error: null }
        : { error: "Invalid auth.profiles. Configure two to eight named Claude Code profiles with different names and absolute directories." }),
    };
  }

  return {
    method,
    apiKey: configuredApiKey,
    apiKeySource: configuredApiKey ? "config" : null,
    error,
  };
}

export function anthropicAuthLabel(method: AnthropicAuthMethod): string {
  return method === "api-key" ? "Anthropic API key" : "Claude subscription";
}

function isAnthropicAuthMethod(value: string): value is AnthropicAuthMethod {
  return (ANTHROPIC_AUTH_METHODS as readonly string[]).includes(value);
}

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.trim() || null;
}
