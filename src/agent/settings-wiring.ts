import type { AllDeps } from "../all-deps.js";
import type { Channel } from "../channels/types.js";
import { ownerSaidLately } from "../sessions/owner-said.js";
import type { SessionStore } from "../sessions/store.js";
import { createTomoSettings, type TomoSettings, type TomoSettingsDeps } from "../settings/tomo-settings.js";
import { createWebSettings, type WebSettingsAccess } from "../settings/web-settings.js";

/** The Study's Settings, and the `settings` tool's view of the same ones: both save through one access. */
export function createSettingsParts(parts: {
  sessions: Pick<SessionStore, "get">;
  getChannel: (name: string) => Channel | undefined;
  /** A limit on tasks changed in the running config. */
  limitsChanged: () => void;
}): { webSettings: WebSettingsAccess; tomoSettings: TomoSettings } {
  const webSettings = createWebSettings({ applied: (key) => { if (key.startsWith("tasks")) parts.limitsChanged(); } });
  const tomoSettings = createTomoSettings({
    settings: webSettings,
    ownerSaid: (key) => ownerSaidLately(parts.sessions.get(key).messages),
    changed: () => (parts.getChannel("web") as (Channel & { settingsChanged?(): void }) | undefined)?.settingsChanged?.(),
  } satisfies AllDeps<TomoSettingsDeps>);
  return { webSettings, tomoSettings };
}
