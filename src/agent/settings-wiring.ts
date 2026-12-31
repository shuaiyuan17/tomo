import type { AllDeps } from "../all-deps.js";
import type { Channel } from "../channels/types.js";
import { ownerSaidSince } from "../sessions/owner-said.js";
import type { SessionStore } from "../sessions/store.js";
import { createTomoSettings, type TomoSettings, type TomoSettingsDeps } from "../settings/tomo-settings.js";
import { createWebSettings, type WebSettingsAccess } from "../settings/web-settings.js";
import type { WebSettingKey } from "../web/protocol.js";

const isTaskLimit = (key: WebSettingKey): boolean => key.startsWith("tasks");

/** The Study's Settings, and the `settings` tool's view of the same ones: both save through one access. */
export function createSettingsParts(parts: {
  sessions: Pick<SessionStore, "get">;
  getChannel: (name: string) => Channel | undefined;
  /** Background tasks are on in this daemon. */
  tasksOn: boolean;
  /** A limit on tasks changed in the running config. */
  limitsChanged: () => void;
}): { webSettings: WebSettingsAccess; tomoSettings: TomoSettings } {
  const webSettings = createWebSettings({ applied: (key) => { if (isTaskLimit(key)) parts.limitsChanged(); } });
  const tomoSettings = createTomoSettings({
    settings: webSettings,
    ownerSaid: (key, since) => ownerSaidSince(parts.sessions.get(key).messages, since),
    unused: (key) => (isTaskLimit(key) && !parts.tasksOn ? "background tasks are turned off (`subsessions.enabled` in config.json)" : undefined),
    changed: () => (parts.getChannel("web") as (Channel & { settingsChanged?(): void }) | undefined)?.settingsChanged?.(),
  } satisfies AllDeps<TomoSettingsDeps>);
  return { webSettings, tomoSettings };
}
