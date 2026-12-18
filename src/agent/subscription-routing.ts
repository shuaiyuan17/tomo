import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { config, type TomoConfig } from "../config.js";
import { ownerT } from "../i18n/index.js";
import { litellmRoutesModel } from "../litellm.js";
import { canonicalModelId } from "../models.js";
import { getSubscriptionProfileMonitor, type SubscriptionProfile, type SubscriptionProfileMonitor } from "./subscription-profiles.js";

// Tests (and old mocked configs) may omit the section: both flags are off unless set.
export function subscriptionProfilesEnabled(): boolean { return (config as { experimental?: Partial<TomoConfig["experimental"]> }).experimental?.subscriptionProfiles === true; }
export function subscriptionFailoverEnabled(): boolean { return (config as { experimental?: Partial<TomoConfig["experimental"]> }).experimental?.subscriptionFailover === true; }

export function profileMonitorForModel(model: string | undefined): SubscriptionProfileMonitor | undefined {
  if (!subscriptionProfilesEnabled() || !config.auth?.profiles || config.auth.method !== "subscription") return undefined;
  if (litellmRoutesModel(config.litellm, canonicalModelId(model ?? config.model))) return undefined;
  return getSubscriptionProfileMonitor();
}

/**
 * The profile a conversation runs on. `current` is the one it already uses: it keeps it
 * unless that account is exhausted AND failover is on. A missing or unreadable usage
 * reading never blocks a turn; only "every account is full" does.
 */
export async function requireAvailableProfile(monitor: SubscriptionProfileMonitor, current?: string): Promise<SubscriptionProfile> {
  const profile = await monitor.forTurn(current, subscriptionFailoverEnabled());
  if (!profile) throw new Error(ownerT("usage")("routeUnavailable"));
  return profile;
}

function sameDirectory(left: string, right: string): boolean {
  try {
    return realpathSync.native(left) === realpathSync.native(right) && statSync(left).isDirectory();
  } catch {
    return false;
  }
}

/** Allow sharing only this workspace's transcripts. Sharing the projects parent also works for a new workspace. */
export function assertSharedProfileHistory(profiles: readonly SubscriptionProfile[], sdkSessionsDir: string): void {
  for (const [i, a] of profiles.entries()) {
    if (profiles.slice(i + 1).some((b) => sameDirectory(a.configDir, b.configDir))) throw new Error(ownerT("usage")("routeDuplicate"));
  }
  const projects = dirname(sdkSessionsDir);
  for (const profile of profiles) {
    const profileProjects = join(profile.configDir, "projects");
    if (!sameDirectory(profileProjects, projects)
      && !sameDirectory(join(profileProjects, basename(sdkSessionsDir)), sdkSessionsDir)) {
      throw new Error(ownerT("usage")("routeHistory", { name: profile.name }));
    }
  }
}
