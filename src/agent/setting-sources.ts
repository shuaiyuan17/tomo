import { join } from "node:path";

/**
 * Which filesystem settings the SDK query loads. One declaration serves both
 * users so they cannot drift: the query option (`sdk-options.ts`) decides which
 * files the CLI reads, and the barred-turn Bash guard (`bash-sandbox.ts`, via
 * `private-memory-guard.ts`) scans exactly those files for foreign `PreToolUse`
 * hooks. A hook in a loaded file can rewrite the sandbox wrap away; one in an
 * unloaded file cannot. Adding `"local"` here makes the guard scan
 * `.claude/settings.local.json` too.
 *
 * `"project"` is required: it makes the CLI load `CLAUDE.md`. `"user"`
 * (`~/.claude/settings.json`) is excluded: the daemon's own Claude Code settings
 * are not this agent's policy.
 */
export const SDK_SETTING_SOURCES = ["project"] as const;

export type SdkSettingSource = (typeof SDK_SETTING_SOURCES)[number];

/** The settings file each loaded source reads, resolved against `workspaceDir`
 *  (the query's `cwd`). A source with no file in the workspace contributes
 *  nothing; the caller treats a missing file as "no hooks". */
export function loadedSettingsFiles(workspaceDir: string): string[] {
  const bySource: Record<SdkSettingSource, string> = {
    project: join(workspaceDir, ".claude", "settings.json"),
  };
  return SDK_SETTING_SOURCES.map((source) => bySource[source]);
}
