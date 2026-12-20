import { z } from "zod";
import { repoCredentialName, repoKey, type ManagedRepoEntry } from "../agent/managed/repo-names.js";
import { CREDENTIAL_NAME_RE } from "../credentials/names.js";
import { block, boolLike, issues, validated } from "./validate.js";

/**
 * A task spawned with `backend: "managed"` runs on Claude Managed Agents:
 * Anthropic hosts its agent loop and a fresh cloud sandbox, billed to the
 * API account (not the subscription). Only when the owner asks for it.
 */
export interface ManagedAgentsConfig {
  /** Off: task_spawn refuses `backend: "managed"`. Existing cloud tasks keep their records. */
  enabled: boolean;
  /** The keychain item (credential broker name) holding the Anthropic API key. Never an env var. */
  credentialName: string;
  /** Model for a cloud task that names none. */
  defaultModel: string;
  /** Each cloud task's spend cap, in US dollars (list price); each owner go-ahead past it adds this much again. */
  perTaskBudgetUsd: number;
  /** API base URL. */
  baseUrl: string;
  /**
   * The GitHub repositories a cloud task may work on (task_spawn `repo`),
   * keyed by lower-case owner/name. Each has its own fine-grained token in
   * the keychain. Empty: no repositories.
   */
  repos: Record<string, ManagedRepoEntry>;
}

export const DEFAULT_MANAGED_AGENTS: ManagedAgentsConfig = {
  enabled: false,
  credentialName: "anthropic-managed-agents-key",
  defaultModel: "claude-opus-5-5",
  perTaskBudgetUsd: 5,
  baseUrl: "https://api.anthropic.com",
  repos: {},
};

/** Field by field: one bad value falls back alone. */
export function parseManagedAgentsConfig(raw: unknown): ManagedAgentsConfig {
  const entry = block("managedAgents", raw);
  const d = DEFAULT_MANAGED_AGENTS;
  return {
    enabled: validated("managedAgents.enabled", boolLike, entry.enabled, d.enabled),
    credentialName: validated("managedAgents.credentialName", z.string().regex(CREDENTIAL_NAME_RE, "expected a credential name"), entry.credentialName, d.credentialName),
    defaultModel: validated("managedAgents.defaultModel", z.string().trim().regex(/^claude-[a-z0-9.-]+$/, "expected a full claude-… model id"), entry.defaultModel, d.defaultModel),
    perTaskBudgetUsd: validated("managedAgents.perTaskBudgetUsd", z.number().finite().gt(0).max(1000), entry.perTaskBudgetUsd, d.perTaskBudgetUsd),
    baseUrl: validated("managedAgents.baseUrl", z.string().url().startsWith("https://"), entry.baseUrl, d.baseUrl),
    repos: parseManagedRepos(entry.repos),
  };
}

/** Repository by repository: a bad entry is left out alone (with an issue), never guessed. */
function parseManagedRepos(raw: unknown): Record<string, ManagedRepoEntry> {
  const entries = validated("managedAgents.repos", z.record(z.string(), z.unknown()), raw, {});
  const out: Record<string, ManagedRepoEntry> = {};
  const credentialName = z.string().regex(CREDENTIAL_NAME_RE, "expected a credential name");
  const schema = z.strictObject({
    access: z.enum(["read", "write"]).optional(),
    readCredential: credentialName.optional(),
    writeCredential: credentialName.optional(),
  });
  for (const [name, value] of Object.entries(entries)) {
    const key = repoKey(name);
    if (!key || key !== name.trim().toLowerCase()) {
      issues.push(`managedAgents.repos: "${name}" is not owner/name (left out)`);
      continue;
    }
    const parsed = validated(`managedAgents.repos["${key}"]`, schema, value, undefined);
    if (!parsed) continue;
    const entry: ManagedRepoEntry = { access: parsed.access ?? "read" };
    if (parsed.readCredential) entry.readCredential = parsed.readCredential;
    if (parsed.writeCredential) entry.writeCredential = parsed.writeCredential;
    if (!repoCredentialName(key, entry, "read") || (entry.access === "write" && !repoCredentialName(key, entry, "write"))) {
      issues.push(`managedAgents.repos["${key}"]: its default credential names are too long; set "readCredential" / "writeCredential" (left out)`);
      continue;
    }
    out[key] = entry;
  }
  return out;
}
