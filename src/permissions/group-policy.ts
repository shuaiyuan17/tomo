import type { GroupSandboxConfig } from "../agent/group-fs-policy.js";
import type { GroupPolicies } from "../config-group-policies.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import { MAX_DAILY_USD, policySettings, type PolicyOutside, type PolicyShell } from "./policy-config.js";
import { resolveModelName } from "../models.js";

/**
 * One resolved policy per group, from `groupPolicies` and the older
 * `groupSandbox`, `groupShellAllowlist` and `groupFullAccess`. Enforcers ask
 * the policy; only the files that validate, reload and write the settings
 * read them. Resolved per question: the first three change live
 * (sandbox-reload.ts), `groupFullAccess` (and preset `owner`) only at a start.
 *
 * | setting | `own` | `barred` |
 * |---|---|---|
 * | none / entry with extras | sandboxed, extras, private memory blocked | same |
 * | `unsandboxed` (or allowlist) | any file, unsandboxed, private not loaded | same |
 * | `groupFullAccess` / preset `owner` | the owner's equal | as with no such setting |
 * | a `groupPolicies` entry | what it says (policy-config.ts) | same |
 *
 * MCP servers run unsandboxed with the owner's access: none unless an entry
 * lists them, all for unsandboxed groups and the owner's equal. The owner's
 * equal: the group's turns count as the owner's own (no private bar, the
 * owner's tools and, on its session, prompt), except slash commands from
 * others, `request_credential`, and turns another conversation steers. A
 * group's task is judged under its `task:` key (`taskAccess`), or as the
 * owner's equal when its parent is one.
 */
export interface GroupPolicy {
  groupKey: string;
  /** On turns that are the group's alone. */
  own: GroupAccess;
  /**
   * What the guards read on a turn behind the private-memory bar: `own` for an
   * ordinary group; for an owner's equal, a turn another conversation has a
   * part in. Never `ownerEquivalent`, never `open`.
   */
  barred: BarredGroupAccess;
  /** The group's own chat may start and manage sub-sessions of its own. */
  tasks: boolean;
}

interface GroupAccess {
  files: {
    /** The file tools reach any path but the guards' own denies; `read` and `write` then add nothing. */
    everywhere: boolean;
    /** Extra directories to read, as configured (group-fs-policy.ts drops what no group may have). */
    read: readonly string[];
    /** Extra directories to read and write. */
    write: readonly string[];
    /** Closed whatever else opens them: the file tools and the sandboxed shell. */
    deny: readonly string[];
    /** From `groupPolicies`: sign-ins closed, and a directory failing the configuration check grants nothing, judged on each call. */
    checked: boolean;
  };
  shell: PolicyShell;
  /** The sandboxed shell may connect to services on this machine. (An unsandboxed one always can.) */
  localhost: boolean;
  /** A request outside the policy: put to the owner, or refused without asking. */
  outside: PolicyOutside;
  /**
   * `not-loaded`: out of the prompt and refused by the tools, but the shell
   * could read it, so never call it blocked.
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
  /** Held alike by the memory index, memory tools, file tools, attachments and the sandboxed shell. */
  memory: MemoryView;
}

/** {@link GroupAccess.memory}. */
export interface MemoryView { visible: "all" | readonly string[]; core: boolean }
/** Every folder and MEMORY.md: the view without a `memory` setting. */
const ALL_MEMORY: MemoryView = Object.freeze({ visible: "all", core: true });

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
 * A group's `barred` access, read per call; the type keeps `own` out of the
 * guards' hands. `once`: with live Allow-once grants. Undefined: nothing but
 * the sandbox.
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
 * What the policies take away, with nothing they give: for a turn several
 * groups share, and for a group's task. No group's directories; an MCP server
 * only when every group has it.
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

/** Preset `owner` gives them through `groupFullAccess`, decided only at a start: written in since, it gives nothing yet. */
function subsessionsOn(groupKey: string, settings: GroupPolicySettings): boolean {
  const policies = settings.groupPolicies;
  const policy = isGroupSessionKey(groupKey) && policies && Object.hasOwn(policies, groupKey) ? policies[groupKey] : undefined;
  return policy !== undefined && policy.preset !== "owner" && policy.closed !== true && policySettings(policy).subsessions;
}

/**
 * With `subsessions` on, the group's own `barred` access without MCP servers
 * (a task loads none); without it, {@link limitsOnly}. Read on every call, so
 * turning the switch off narrows a running task from its next call.
 */
export function taskAccess(parentKey: string, settings: GroupPolicySettings): BarredGroupAccess {
  if (!subsessionsOn(parentKey, settings)) return limitsOnly(isGroupSessionKey(parentKey) ? [parentKey] : [], settings);
  return { ...barredAccess(parentKey, settings), mcpServers: [] };
}

/** {@link groupSpending}. */
export interface GroupSpending {
  /** Its daily cap in US dollars (list-price estimate); undefined: no cap. 0: nothing may be spent. */
  dailyUsd?: number;
  /** The model it runs on unless `/model` was set in it; undefined: the default. */
  model?: string;
}

/** Not access, so read for any entry. A cap the check would refuse reads as 0: nothing to spend, never no cap. */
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

/**
 * Strict delivery: the group's own session speaks in its chat only through
 * `send_message`; the text of its turns is never posted. Not access, so read
 * for any entry, and per turn like the rest (a reload turns it on or off).
 */
export function groupStrictDelivery(groupKey: string, settings: GroupPolicySettings): boolean {
  const policies = settings.groupPolicies;
  return isGroupSessionKey(groupKey) && policies !== undefined && Object.hasOwn(policies, groupKey) && policies[groupKey]!.strictDelivery === true;
}
