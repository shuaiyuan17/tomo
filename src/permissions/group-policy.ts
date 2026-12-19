import type { GroupSandboxConfig } from "../agent/group-fs-policy.js";
import type { GroupPolicies } from "../config-group-policies.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import { MAX_DAILY_USD, policySettings, type PolicyOutside, type PolicyShell } from "./policy-config.js";
import { resolveModelName } from "../models.js";

/**
 * One resolved policy per group (#1028): the ONE reader of the settings
 * that say what a group may do: `groupPolicies`, and the three older ones
 * (`groupSandbox`, `groupShellAllowlist`, `groupFullAccess`). Everything that enforces or
 * composes asks the policy; nothing else looks at the settings. (What stays:
 * the files that validate, reload and write them, and the grant records in
 * `groupSandbox`, which are not access.)
 *
 * Plain data, JSON-safe: a UI can be handed it as it is.
 *
 * RESOLVED ON EVERY QUESTION, NEVER KEPT. The settings take effect at
 * different times: `groupPolicies`, `groupSandbox` and `groupShellAllowlist` from the next
 * tool call (permissions/sandbox-reload.ts changes the live config object;
 * `Agent.barredGroupAccess` has it look at the file first), `groupFullAccess`
 * at the next start (the groups `groupPolicies` gives preset `owner` are added
 * to it when config.ts reads the file, and at no other time). Each policy is built from the config in memory, so both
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
 * | a `groupPolicies` entry | what it says (policy-config.ts) | the same |
 * | preset `owner` | the owner's equal | a group with no setting |
 *
 * A group named both in `groupPolicies` and in an older setting is refused
 * before it gets here (config-group-policies.ts).
 *
 * MCP servers (`mcpServers`): none, unless a `groupPolicies` entry lists them;
 * all of them for an unsandboxed group and for the owner's equal. They run
 * outside the sandbox with the owner's access, so nothing else here holds one.
 * Asked on every call (agent/mcp-access.ts, through the private-memory gate).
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
 * A task is judged under its own `task:` key, which no group setting names.
 * Its parent group's `own.ownerEquivalent` passes to it (`Agent.taskScopeIsGroup`).
 * Otherwise it gets {@link taskAccess}: the parent's `barred` access, MCP
 * servers aside, while the parent has `subsessions` on (it is the group's own
 * chat that starts its tasks then, and a task may do what that chat may, no
 * more); without the switch only what its parent's policy takes away
 * ({@link limitsOnly}), extras and unsandboxed shell never included.
 *
 * ## Sub-sessions (`tasks`)
 *
 * Whether the group's own chat has the sub-session tools (task_spawn,
 * task_status, …), its tasks belonging to it: the owner's equal, or a
 * `groupPolicies` entry with `subsessions: true` that is not closed. Cloud and
 * agent CLI tasks stay the owner's equal's (subsessions/service.ts).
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
  /** The group's own chat may start and manage sub-sessions of its own. */
  tasks: boolean;
}

export interface GroupAccess {
  files: {
    /** The file tools reach any path but the guards' own denies; `read` and `write` then add nothing. */
    everywhere: boolean;
    /** Extra directories to read, as configured (group-fs-policy.ts drops what no group may have). */
    read: readonly string[];
    /** Extra directories to read and write. */
    write: readonly string[];
    /** Closed whatever else opens them: the file tools and the sandboxed shell. */
    deny: readonly string[];
    /**
     * From `groupPolicies`: sign-ins are closed and a directory that fails the
     * configuration check grants nothing, judged again on each call
     * (group-fs-policy.ts). The older settings keep what they always gave.
     */
    checked: boolean;
  };
  shell: PolicyShell;
  /** The sandboxed shell may connect to services on this machine. (An unsandboxed one always can.) */
  localhost: boolean;
  /** A request outside the policy: put to the owner, or refused without asking. */
  outside: PolicyOutside;
  /**
   * `blocked`: nothing on the turn reaches `memory/private/`. `not-loaded`:
   * left out of the prompt and refused by the tools, but the shell could read
   * it, so never call that blocked. `open`: as for the owner.
   */
  privateMemory: "blocked" | "not-loaded" | "open";
  /** The MCP servers it may use, Tomo's own tools aside: by name, or every one. */
  mcpServers: GroupMcpServers;
  /** Treated as the owner: their tools, tasks and connectors, and no guard at all. */
  ownerEquivalent: boolean;
  /** Tomo's own tools turned off (`tomoTools.deny`): left out of the session's list, and refused by the gate on every call. */
  tomoToolsDeny: readonly string[];
  /** The file tools may write; false: Write, Edit and NotebookEdit are refused, and the sandboxed shell writes only its temp directory. */
  fileWrite: boolean;
  /**
   * The shared memory it sees (`memory`): the folders under memory/, or all of
   * them; whether MEMORY.md is in it. Held by the prompt's memory index, the
   * memory tools, the file tools, attachments and the sandboxed shell alike.
   */
  memory: MemoryView;
}

/** {@link GroupAccess.memory}. */
export interface MemoryView { visible: "all" | readonly string[]; core: boolean }
/** What every group saw before `memory` was a setting. */
export const ALL_MEMORY: MemoryView = Object.freeze({ visible: "all", core: true });

/** What all of `views` see: the folders each one names, MEMORY.md when each has it. */
function sharedMemory(views: readonly MemoryView[]): MemoryView {
  const lists = views.map((v) => v.visible).filter((v): v is readonly string[] => v !== "all");
  const visible = lists.length === 0 ? "all" : lists.reduce((a, b) => a.filter((f) => b.includes(f)));
  return { visible, core: views.every((v) => v.core) };
}

export type GroupMcpServers = "all" | readonly string[];

/** The servers every one of `parts` may use; none when there is no part to ask. */
function sharedMcpServers(parts: readonly GroupMcpServers[]): GroupMcpServers {
  if (parts.length === 0) return [];
  return parts.reduce((a, b) => (a === "all" ? b : b === "all" ? a : a.filter((name) => b.includes(name))));
}

export type BarredGroupAccess = GroupAccess & { privateMemory: "blocked" | "not-loaded"; ownerEquivalent: false };

/**
 * What the guards are handed: a group's `barred` access, read per call.
 * `once`: with the session's live Allow-once grants added. `agentId`: the subagent that asks (agent/subagent-audiences.ts). Undefined: the
 * default, nothing but the sandbox. The type keeps `own` out of their hands.
 */
export type BarredGroupAccessFor = (groupKey: string, opts: { once: boolean; agentId?: string }) => BarredGroupAccess | undefined;

/** The settings as `config` holds them. One that is absent grants nothing. */
export interface GroupPolicySettings {
  groupSandbox?: GroupSandboxConfig;
  groupShellAllowlist?: readonly string[];
  groupFullAccess?: readonly string[];
  groupPolicies?: GroupPolicies;
}

function barredAccess(groupKey: string, settings: GroupPolicySettings): BarredGroupAccess {
  const policies = settings.groupPolicies;
  const policy = policies && Object.hasOwn(policies, groupKey) ? policies[groupKey] : undefined;
  if (policy) {
    // The owner's equal has no limits of its own; where it does not count, a group with no setting.
    const s = policySettings(policy.preset === "owner" ? {} : policy);
    if (policy.closed) {
      return {
        files: { everywhere: false, read: [], write: [], deny: ["/"], checked: true },
        shell: "off", localhost: false, outside: "refuse", privateMemory: "blocked", mcpServers: [], ownerEquivalent: false,
        tomoToolsDeny: s.tomoToolsDeny, fileWrite: false, memory: { visible: [], core: false },
      };
    }
    const unsandboxed = s.shell === "unsandboxed";
    return {
      files: { everywhere: unsandboxed, ...s.files, checked: true },
      shell: s.shell,
      localhost: s.localhost,
      outside: s.outside,
      // Refused by the check; read as the strictest here all the same.
      privateMemory: s.privateMemory === "not-loaded" ? "not-loaded" : "blocked",
      mcpServers: s.mcpServers,
      ownerEquivalent: false,
      tomoToolsDeny: s.tomoToolsDeny,
      fileWrite: s.fileWrite,
      memory: s.memory,
    };
  }
  const entry = settings.groupSandbox?.groups?.[groupKey];
  // The older list counts only for a group with no entry: an entry that
  // sandboxes a group must not be undone by a line left over in the list.
  const unsandboxed = entry ? entry.unsandboxed === true : settings.groupShellAllowlist?.includes(groupKey) === true;
  return {
    files: { everywhere: unsandboxed, read: [...(entry?.extraRead ?? [])], write: [...(entry?.extraWrite ?? [])], deny: [], checked: false },
    shell: unsandboxed ? "unsandboxed" : "sandboxed",
    localhost: unsandboxed,
    outside: "ask",
    privateMemory: unsandboxed ? "not-loaded" : "blocked",
    mcpServers: unsandboxed ? "all" : [],
    ownerEquivalent: false,
    tomoToolsDeny: [],
    fileWrite: true,
    memory: ALL_MEMORY,
  };
}

/**
 * What the groups' policies take away, with nothing they give: for a turn that
 * several groups have a part in, and for a group's task. Neither gets any
 * group's directories; neither may be a way past one group's "no shell" or deny.
 * An MCP server is there when every one of the groups has it.
 */
export function limitsOnly(groupKeys: readonly string[], settings: GroupPolicySettings): BarredGroupAccess {
  const parts = groupKeys.map((key) => barredAccess(key, settings));
  return {
    files: { everywhere: false, read: [], write: [], deny: [...new Set(parts.flatMap((p) => p.files.deny))], checked: parts.some((p) => p.files.checked) },
    shell: parts.some((p) => p.shell === "off") ? "off" : "sandboxed",
    localhost: false,
    outside: parts.some((p) => p.outside === "refuse") ? "refuse" : "ask",
    privateMemory: "blocked",
    mcpServers: sharedMcpServers(parts.map((p) => p.mcpServers)),
    ownerEquivalent: false,
    // What any of them turns off stays off.
    tomoToolsDeny: [...new Set(parts.flatMap((p) => p.tomoToolsDeny))],
    fileWrite: parts.every((p) => p.fileWrite),
    memory: parts.length === 0 ? ALL_MEMORY : sharedMemory(parts.map((p) => p.memory)),
  };
}

export function resolveGroupPolicy(groupKey: string, settings: GroupPolicySettings): GroupPolicy {
  const barred = barredAccess(groupKey, settings);
  const full = isGroupSessionKey(groupKey) && Array.isArray(settings.groupFullAccess) && settings.groupFullAccess.includes(groupKey);
  const own: GroupAccess = full
    ? { files: { everywhere: true, read: [], write: [], deny: [], checked: false }, shell: "unsandboxed", localhost: true, outside: "ask", privateMemory: "open", mcpServers: "all", ownerEquivalent: true, tomoToolsDeny: [], fileWrite: true, memory: ALL_MEMORY }
    : barred;
  return { groupKey, own, barred, tasks: full || subsessionsOn(groupKey, settings) };
}

/**
 * A `groupPolicies` entry turns the sub-session tools on, and is not closed.
 * Preset `owner` gives them through `groupFullAccess`, decided at the start
 * only (as `barredAccess` reads it): written in since, it gives nothing yet.
 */
function subsessionsOn(groupKey: string, settings: GroupPolicySettings): boolean {
  const policies = settings.groupPolicies;
  const policy = isGroupSessionKey(groupKey) && policies && Object.hasOwn(policies, groupKey) ? policies[groupKey] : undefined;
  return policy !== undefined && policy.preset !== "owner" && policy.closed !== true && policySettings(policy).subsessions;
}

/**
 * What a task whose owning scope is the group `parentKey` may reach (not the
 * owner's equal's, whose tasks are the owner's equal). With `subsessions` on:
 * the group's own `barred` access (its shell, its directories, private memory
 * no more open than for the group), never an MCP server (a task loads none).
 * Without it: {@link limitsOnly}. Read on every call, so a switch turned off
 * narrows a running task from its next tool call.
 */
export function taskAccess(parentKey: string, settings: GroupPolicySettings): BarredGroupAccess {
  if (!subsessionsOn(parentKey, settings)) return limitsOnly(isGroupSessionKey(parentKey) ? [parentKey] : [], settings);
  return { ...barredAccess(parentKey, settings), mcpServers: [] };
}

/** {@link groupSpending}. */
export interface GroupSpending {
  /** Its daily cap in US dollars (list-price estimate); undefined: none, as before. 0: nothing may be spent. */
  dailyUsd?: number;
  /** The model it runs on unless `/model` was set in it; undefined: the default. */
  model?: string;
}

/**
 * A group's `budget` and `model`: what it may spend in a day and what it runs
 * on. Not access, so read for any entry, closed or the owner's equal. A cap the
 * check would refuse (only a hand-edited file that skipped it) reads as 0:
 * nothing to spend, never no cap.
 */
export function groupSpending(groupKey: string, settings: GroupPolicySettings): GroupSpending {
  const policies = settings.groupPolicies;
  const policy = isGroupSessionKey(groupKey) && policies && Object.hasOwn(policies, groupKey) ? policies[groupKey] : undefined;
  if (!policy) return {};
  const daily = policy.budget?.dailyUsd;
  const model = policy.model === undefined ? null : resolveModelName(policy.model);
  return {
    ...(daily !== undefined ? { dailyUsd: Number.isFinite(daily) && daily > 0 && daily <= MAX_DAILY_USD ? daily : 0 } : {}),
    ...(model ? { model } : {}),
  };
}
