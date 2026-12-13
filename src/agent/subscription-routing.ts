import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { config } from "../config.js";
import { ownerT } from "../i18n/index.js";
import { litellmRoutesModel } from "../litellm.js";
import { canonicalModelId } from "../models.js";
import { getSubscriptionProfileMonitor, type SubscriptionProfile, type SubscriptionProfileMonitor } from "./subscription-profiles.js";

export function profileMonitorForModel(model: string | undefined): SubscriptionProfileMonitor | undefined {
  if (!config.auth?.profiles || config.auth.method !== "subscription") return undefined;
  if (litellmRoutesModel(config.litellm, canonicalModelId(model ?? config.model))) return undefined;
  return getSubscriptionProfileMonitor();
}

/** A missing reading is not permission to use the daemon's default login. */
export async function requireAvailableProfile(monitor: SubscriptionProfileMonitor): Promise<SubscriptionProfile> {
  const profile = await monitor.forTurn();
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
  if (profiles.length === 2 && sameDirectory(profiles[0].configDir, profiles[1].configDir)) {
    throw new Error(ownerT("usage")("routeDuplicate"));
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
