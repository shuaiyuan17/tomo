import { join } from "node:path";

/**
 * Which filesystem settings the SDK loads, declared once for the query option
 * and for the barred-turn Bash guard, which scans exactly those files for
 * foreign `PreToolUse` hooks (a loaded hook could rewrite the sandbox away).
 * `"project"` is needed for `CLAUDE.md`; `"user"` is the daemon's own, not policy.
 */
export const SDK_SETTING_SOURCES = ["project"] as const;

type SdkSettingSource = (typeof SDK_SETTING_SOURCES)[number];

/** The settings file each loaded source reads, resolved against `workspaceDir`
 *  (the query's `cwd`). A source with no file in the workspace contributes
 *  nothing; the caller treats a missing file as "no hooks". */
export function loadedSettingsFiles(workspaceDir: string): string[] {
  const bySource: Record<SdkSettingSource, string> = {
    project: join(workspaceDir, ".claude", "settings.json"),
  };
  return SDK_SETTING_SOURCES.map((source) => bySource[source]);
}
