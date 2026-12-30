import type { WebSpaceAccess } from "../channels/web.js";
import type { CronJob } from "../cron/types.js";
import { formatSchedule } from "../cron/format.js";
import type { McpConfigEdit } from "../mcp/config-edit.js";
import { mcpEntryFingerprints } from "../mcp/external-config.js";
import type { WebSettingsAccess } from "../settings/web-settings.js";
import type { VoiceSettingsAccess } from "../voice/settings.js";
import type { WebMcpEditResult, WebSettingKey, WebSettingValue } from "../web/protocol.js";
import type { OwnerActionLog } from "./log.js";
import type { TodoItem, TodoResolution } from "../todos/store.js";
import { stateToken, type OwnerAction } from "./note.js";

/**
 * Each write of the app as recorded actions. The web process calls the
 * `OwnerAction` makers after the writes it does itself (web/data.ts,
 * web/inspection.ts); the daemon hands the web channel its accesses wrapped
 * by the `recorded…` ones. Only the app reaches either, so what Tomo changes
 * with its tools is never recorded.
 */

type Recorder = Pick<OwnerActionLog, "record">;
const THERE = "there";
const AFTER_RESTART = "takes effect after a restart";

/** A delete makes a new trash id each time, so one id's rows are that delete and its undo. */
export function shelfFileDeleted(path: string, trashId: string): OwnerAction {
  return { kind: "shelf-file", id: trashId, label: path, aspect: "exists", before: THERE, after: null, did: "deleted" };
}

export function shelfFileRestored(path: string, trashId: string): OwnerAction[] {
  const folder = path.includes("/") ? path.slice(0, path.indexOf("/")) : undefined;
  return [
    { kind: "shelf-file", id: trashId, label: path, aspect: "exists", before: null, after: THERE, did: "put back from the trash" },
    // Putting a file back makes its folder again when that was deleted too.
    ...(folder !== undefined ? [{ ...shelfFolderMade(folder), implied: true as const }] : []),
  ];
}

export function shelfFolderDeleted(name: string): OwnerAction {
  return { kind: "shelf-folder", id: name, label: name, aspect: "exists", before: THERE, after: null, did: "deleted" };
}

export function shelfFolderMade(name: string): OwnerAction {
  return { kind: "shelf-folder", id: name, label: name, aspect: "exists", before: null, after: THERE, did: "made" };
}

export function personaSaved(name: string, before: string | null, after: string | null): OwnerAction {
  return { kind: "persona", id: name, label: name, aspect: "content", before, after, did: before === null ? "written" : "edited" };
}

const OPEN = "open";

export function todoClosed(record: TodoResolution): OwnerAction {
  return { kind: "todo", id: record.id, label: `${record.id} ${record.title}`, aspect: "state", before: OPEN, after: record.resolution,
    did: record.resolution === "done" ? "marked done" : "deleted" };
}

export function todoReopened(item: TodoItem, from: TodoResolution["resolution"]): OwnerAction {
  return { kind: "todo", id: item.id, label: `${item.id} ${item.title}`, aspect: "state", before: from, after: OPEN, did: "opened again" };
}

const jobToken = ({ name, message, schedule }: CronJob) => stateToken([name, message, schedule]);

export function jobCreated(job: CronJob): OwnerAction {
  return { kind: "job", id: job.id, label: job.name, aspect: "exists", before: null, after: jobToken(job), did: `created (${formatSchedule(job.schedule)})` };
}

export function jobDeleted(job: CronJob): OwnerAction {
  return { kind: "job", id: job.id, label: job.name, aspect: "exists", before: jobToken(job), after: null, did: "deleted" };
}

export function jobSwitched(job: CronJob, enabled: boolean): OwnerAction {
  return { kind: "job", id: job.id, label: job.name, aspect: "enabled", before: String(job.enabled), after: String(enabled), did: enabled ? "turned on" : "paused" };
}

export function jobEdited(before: CronJob, after: CronJob): OwnerAction[] {
  const about = { kind: "job", id: after.id, label: after.name } as const;
  return [
    { ...about, aspect: "name", before: stateToken(before.name), after: stateToken(after.name), did: "renamed", from: before.name, to: after.name },
    { ...about, aspect: "schedule", before: stateToken(before.schedule), after: stateToken(after.schedule), did: "rescheduled",
      from: formatSchedule(before.schedule), to: formatSchedule(after.schedule) },
    { ...about, aspect: "message", before: stateToken(before.message), after: stateToken(after.message), did: "instructions edited" },
  ];
}

export function groupPolicyChanged(key: string, title: string | undefined, before: unknown, after: unknown): OwnerAction {
  return { kind: "group", id: key, label: title ?? key, aspect: "entry", before: stateToken(before ?? null), after: stateToken(after ?? null), did: "changed" };
}

export function recordedSpaces(access: WebSpaceAccess, log: Recorder): WebSpaceAccess {
  const titleOf = (id: string) => access.list().find((space) => space.id === id)?.title;
  return {
    ...access,
    create(...input) {
      const space = access.create(...input);
      log.record({ kind: "space", id: space.id, label: space.title, aspect: "exists", before: null, after: THERE, did: "created" });
      return space;
    },
    update(id, change) {
      const before = titleOf(id);
      const space = access.update(id, change);
      if (before !== undefined) {
        log.record({ kind: "space", id, label: space.title, aspect: "name", before: stateToken(before), after: stateToken(space.title), did: "renamed", from: before, to: space.title });
      }
      return space;
    },
    saveInstructions(id, text, rev) {
      const before = rev ?? access.instructions(id).rev;
      const saved = access.saveInstructions(id, text, rev);
      log.record({ kind: "space", id, label: titleOf(id) ?? id, aspect: "instructions", before, after: saved.rev, did: "instructions edited" });
      return saved;
    },
    remove(id) {
      const space = access.remove(id);
      log.record({ kind: "space", id, label: space.title, aspect: "exists", before: THERE, after: null, did: "deleted" });
      return space;
    },
  };
}

/** Whether a setting's values may be told, or only that it changed: a key that ever holds a secret is `false`. */
const VALUES_TOLD: Readonly<Record<WebSettingKey, boolean>> = {
  proactiveDelivery: true, model: true, effort: true, locale: true, showThinking: true, steering: true,
  notifyOwnerOnSuppressedErrors: true, continuity: true, city: true,
  tasksRunning: true, tasksOpen: true, tasksRunningPerProject: true, tasksOpenPerProject: true,
};
const valueText = (value: WebSettingValue) => value === null ? "not set" : typeof value === "boolean" ? (value ? "on" : "off") : String(value);

export function recordedSettings(access: WebSettingsAccess, log: Recorder): WebSettingsAccess {
  return {
    ...access,
    save(key, value, from) {
      const result = access.save(key, value, from);
      if (result.ok) {
        const to = result.setting.value;
        log.record({ kind: "setting", id: key, label: key, aspect: "value", before: stateToken(from), after: stateToken(to), did: "changed",
          ...(VALUES_TOLD[key] ? { from: valueText(from), to: valueText(to) } : {}), ...(result.setting.pending ? { note: AFTER_RESTART } : {}) });
      }
      return result;
    },
  };
}

export function recordedVoice(access: VoiceSettingsAccess, current: () => string, log: Recorder): VoiceSettingsAccess {
  return {
    ...access,
    async set(language) {
      const from = current();
      const result = await access.set(language);
      if (result.ok && result.changed) {
        const to = result.settings.language;
        log.record({ kind: "setting", id: "voice.language", label: "voice.language", aspect: "value", before: stateToken(from), after: stateToken(to), did: "changed", from, to });
      }
      return result;
    },
  };
}

/** Names only: an entry's URL, headers and environment can hold secrets. */
export function recordedMcpEdit(run: (edit: McpConfigEdit) => WebMcpEditResult, log: Recorder): (edit: McpConfigEdit) => WebMcpEditResult {
  return (edit) => {
    const result = run(edit);
    if (!result.ok) return result;
    const about = (name: string) => ({ kind: "mcp-server", id: name, label: name, note: AFTER_RESTART }) as const;
    if (edit.op === "add") {
      const tokens = mcpEntryFingerprints(edit.servers);
      log.record(...result.names.map((name): OwnerAction => ({ ...about(name), aspect: "exists", before: null, after: tokens[name] ?? THERE, did: "added" })));
    } else if (edit.op === "remove") {
      log.record({ ...about(edit.name), aspect: "exists", before: edit.from, after: null, did: "removed" });
    } else {
      log.record({ ...about(edit.name), aspect: "enabled", before: String(!edit.enabled), after: String(edit.enabled), did: edit.enabled ? "turned on" : "turned off" });
    }
    return result;
  };
}
