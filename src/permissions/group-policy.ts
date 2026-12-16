import type { GroupSandboxConfig } from "../agent/group-fs-policy.js";
import { isGroupSessionKey } from "../sessions/keys.js";

/**
 * One resolved policy per group (#1028): the ONE reader of the three settings
 * that say what a group may do (`groupSandbox`, the older
 * `groupShellAllowlist`, `groupFullAccess`). Everything that enforces or
 * composes asks the policy; nothing else looks at the settings. (What stays:
 * the files that validate, reload and write them, and the grant records in
 * `groupSandbox`, which are not access.)
 *
 * Plain data, JSON-safe: a UI can be handed it as it is.
 *
 * RESOLVED ON EVERY QUESTION, NEVER KEPT. The settings take effect at
 * different times: `groupSandbox` and `groupShellAllowlist` from the next
 * tool call (permissions/sandbox-reload.ts changes the live config object;
 * `Agent.barredGroupAccess` has it look at the file first), `groupFullAccess`
 * at the next start. Each policy is built from the config in memory, so both
 * hold without this module knowing about either; a kept policy would freeze
 * the first two.
 *
 * ## What each setting translates to
 *
 * | setting | `own` | `barred` |
 * |---|---|---|
 * | none, or an entry with extra directories | sandboxed, the extras, private memory blocked | the same |
 * | `unsandboxed` (or the allowlist, for a group with no entry) | any file, unsandboxed, private memory not loaded | the same |
 * | `groupFullAccess` | the owner's equal | what the other two settings give |
 *
 * ## The owner's equal (`groupFullAccess`)
 *
 * A turn that belongs to a listed group (`Agent.fullAccessGroup`: the
 * group's own session, or the group summoned into the owner's DM) is
 * handled as the owner's own turn:
 * - no private-memory bar (`privateMemoryBarFor` returns null): the shell is
 *   not sandboxed, the file tools and the memory tools reach everything the
 *   owner's do (`memory/private/`, `data/`, other groups' memory, MEMORY.md),
 *   attachments are not filtered, and nothing is put to the owner as a
 *   permission request (there is nothing left to ask for);
 * - the owner's tools: on the group's own session the sub-session tools
 *   (its tasks are the group's and report to it), Tomo's home and the
 *   claude.ai connectors; summoned into the owner's DM, the owner's tasks
 *   and private people records (internal-server.ts `isOwnAudience`);
 * - on its own session the owner's prompt, private memory included
 *   (`session-prompt.ts`). Summoned into the DM it keeps the shared prompt
 *   the owner's own turns get during a summon, and `Agent.isOwnAudienceTurn`
 *   stays false: notes for the owner alone and web steering wait for the
 *   owner's own turn.
 *
 * What stays: slash commands from anyone but the owner are ignored (that is
 * about who the owner is, not about access), and `request_credential` is the
 * owner's own DM only (the value is typed as the next message in the chat the
 * turn came from, which for a group is the group). A turn another
 * conversation is steering (another group's delegate, which proactive-send
 * refuses; a mixed batch) gets nothing from the list.
 *
 * Off by default. Meant for an instance that keeps nothing private, or a
 * group whose members the owner trusts with everything.
 *
 * ## A group's tasks
 *
 * A task is judged under its own `task:` key, which no group setting names:
 * `barred` never passes to it, extras and unsandboxed shell included. Only
 * `own.ownerEquivalent` of its parent group does (`Agent.taskScopeIsGroup`).
 */
export interface GroupPolicy {
  groupKey: string;
  /** On turns that are the group's alone. */
  own: GroupAccess;
  /**
   * On a turn behind the private-memory bar, the one thing the guards read:
   * every turn of an ordinary group (then it equals `own`), and for an owner's
   * equal only a turn another conversation has a part in, which must not get
   * `own`. Never `ownerEquivalent`, never `open`.
   */
  barred: BarredGroupAccess;
}

export interface GroupAccess {
  files: {
    /** The file tools reach any path but the guards' own denies; `read` and `write` then add nothing. */
    everywhere: boolean;
    /** Extra directories to read, as configured (group-fs-policy.ts drops what no group may have). */
    read: readonly string[];
    /** Extra directories to read and write. */
    write: readonly string[];
  };
  shell: "sandboxed" | "unsandboxed";
  /**
   * `blocked`: nothing on the turn reaches `memory/private/`. `not-loaded`:
   * left out of the prompt and refused by the tools, but the shell could read
   * it, so never call that blocked. `open`: as for the owner.
   */
  privateMemory: "blocked" | "not-loaded" | "open";
  /** Treated as the owner: their tools, tasks and connectors, and no guard at all. */
  ownerEquivalent: boolean;
}

export type BarredGroupAccess = GroupAccess & { privateMemory: "blocked" | "not-loaded"; ownerEquivalent: false };

/**
 * What the guards are handed: a group's `barred` access, read per call.
 * `once`: with the session's live Allow-once grants added. Undefined: the
 * default, nothing but the sandbox. The type keeps `own` out of their hands.
 */
export type BarredGroupAccessFor = (groupKey: string, opts: { once: boolean }) => BarredGroupAccess | undefined;

/** The settings as `config` holds them. One that is absent grants nothing. */
export interface GroupPolicySettings {
  groupSandbox?: GroupSandboxConfig;
  groupShellAllowlist?: readonly string[];
  groupFullAccess?: readonly string[];
}

export function resolveGroupPolicy(groupKey: string, settings: GroupPolicySettings): GroupPolicy {
  const entry = settings.groupSandbox?.groups?.[groupKey];
  // The older list counts only for a group with no entry: an entry that
  // sandboxes a group must not be undone by a line left over in the list.
  const unsandboxed = entry ? entry.unsandboxed === true : settings.groupShellAllowlist?.includes(groupKey) === true;
  const barred: BarredGroupAccess = {
    files: { everywhere: unsandboxed, read: [...(entry?.extraRead ?? [])], write: [...(entry?.extraWrite ?? [])] },
    shell: unsandboxed ? "unsandboxed" : "sandboxed",
    privateMemory: unsandboxed ? "not-loaded" : "blocked",
    ownerEquivalent: false,
  };
  const full = isGroupSessionKey(groupKey) && Array.isArray(settings.groupFullAccess) && settings.groupFullAccess.includes(groupKey);
  const own: GroupAccess = full
    ? { files: { everywhere: true, read: [], write: [] }, shell: "unsandboxed", privateMemory: "open", ownerEquivalent: true }
    : barred;
  return { groupKey, own, barred };
}
