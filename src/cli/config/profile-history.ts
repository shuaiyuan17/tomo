import { mkdir, realpath, symlink } from "node:fs/promises";
import { basename, join } from "node:path";
import type { SubscriptionProfiles } from "../../auth.js";

/** Link only Tomo's workspace transcript directory. Never replace existing history or link credentials. */
export async function prepareProfileHistory(profiles: SubscriptionProfiles, sdkSessionsDir: string): Promise<void> {
  await mkdir(sdkSessionsDir, { recursive: true, mode: 0o700 });
  const canonical = await realpath(sdkSessionsDir);
  for (const profile of profiles) await mkdir(profile.configDir, { recursive: true, mode: 0o700 });
  const real = await Promise.all(profiles.map((p) => realpath(p.configDir)));
  if (new Set(real).size !== real.length) throw new Error("Two Claude Code directories point to the same profile.");
  for (const { configDir } of profiles) {
    const projects = join(configDir, "projects");
    await mkdir(projects, { recursive: true, mode: 0o700 });
    const dest = join(projects, basename(sdkSessionsDir));
    try {
      await symlink(canonical, dest, "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (await realpath(dest) !== canonical) {
        throw new Error(`Existing Claude Code history at ${dest} points elsewhere. Choose a fresh profile directory.`, { cause: err });
      }
    }
  }
}
