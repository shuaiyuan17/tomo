import { config } from "../config.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import { SUBSESSION_SELF_TOOL_NAMES } from "../mcp/task-tool-names.js";
import type { PermissionAccess, PermissionAssessment, PermissionBroker } from "../permissions/broker.js";
import { limitsOnly, resolveGroupPolicy, taskAccess, type BarredGroupAccess } from "../permissions/group-policy.js";
import type { GroupSandboxReload } from "../permissions/sandbox-reload.js";
import type { SessionStore } from "../sessions/index.js";
import { isGroupSessionKey, isTaskSessionKey, parseRawSessionKey } from "../sessions/keys.js";
import { MIXED_AUDIENCE_KEY } from "./audience.js";
import { groupMcpNotice, groupMcpNoticePath, groupMcpNoticeSettled, settleGroupMcpNotice } from "./group-mcp-notice.js";
import { isPluginMcpServer, mayUseMcpServer, projectMcpServers } from "./mcp-access.js";
import { policyModel } from "./model-switch.js";
import { privateMemoryBarFor } from "./permissions.js";
import { assessGroupPermission, attachmentBarredFor } from "./private-memory-guard.js";
import type { TurnScope } from "./turn-scope.js";

export interface SessionAccessDeps {
  scope: TurnScope;
  sandboxReload: Pick<GroupSandboxReload, "refresh">;
  permissionBroker: () => Pick<PermissionBroker, "withOnceGrants">;
  parentKeyOf: (taskKey: string) => string | undefined;
  sessions: Pick<SessionStore, "getEntry" | "listActiveEntries">;
  isAllowed: (channelName: string, chatId: string) => boolean;
  sendNotification: (text: OwnerText) => Promise<void>;
  notifyOwner: (text: OwnerText) => Promise<boolean>;
}

/**
 * Policy and privacy decisions for every session and live turn: combines
 * `GroupPolicy`, live `TurnScope`, subagent attribution, task parent scope,
 * Allow-once grants, and hot-reloaded sandbox config.
 */
export class SessionAccess {
  constructor(private readonly deps: SessionAccessDeps) {}

  /**
   * Is a task's owning scope a group? Privacy follows the scope that spawned
   * the task. An unknown scope (no record, unreadable table) counts as a
   * group: fail closed.
   */
  taskScopeIsGroup(key: string): boolean {
    const parent = this.deps.parentKeyOf(key);
    // A `groupFullAccess` group's task is the owner's equal, like its turns.
    return parent === undefined ? true : isGroupSessionKey(parent) && !resolveGroupPolicy(parent, config).own.ownerEquivalent;
  }

  /** A group session, or a sub-session whose owning scope is a group (or unknown). */
  isGroupScoped(sessionKey: string): boolean {
    return isTaskSessionKey(sessionKey) ? this.taskScopeIsGroup(sessionKey) : isGroupSessionKey(sessionKey);
  }

  /**
   * What a barred turn of `groupKey` on `sessionKey` may reach right now: its
   * policy (followed in the file, but for `groupFullAccess`) plus
   * the Allow-once grants live on this session's turns.
   */
  barredGroupAccess(sessionKey: string, groupKey: string, opts: { once: boolean; agentId?: string } = { once: true }): BarredGroupAccess {
    this.deps.sandboxReload.refresh();
    const turns = this.deps.scope.turnsFor(sessionKey, opts.agentId);
    if (groupKey === MIXED_AUDIENCE_KEY) {
      return limitsOnly((turns.liveAudiences(sessionKey) ?? []).filter(isGroupSessionKey), config);
    }
    // A group's task: what its group's own chat may do while it has `subsessions` on, else none of what the group was given and all it was denied.
    if (isTaskSessionKey(groupKey)) {
      const parent = this.deps.parentKeyOf(groupKey);
      // Whose it is cannot be told: every group's limits, rather than none.
      if (parent === undefined) return { ...limitsOnly(Object.keys(config.groupPolicies ?? {}), config), mcpServers: [] };
      return taskAccess(parent, config);
    }
    // Another group has a part in this turn (it delegated it): not a way for
    // one with a policy to use what this group has, nor the other way round.
    const others = (turns.liveAudiences(sessionKey) ?? []).filter((a) => a !== groupKey && isGroupSessionKey(a));
    if (others.length > 0 && [groupKey, ...others].some((key) => Object.hasOwn(config.groupPolicies ?? {}, key))) {
      return limitsOnly([groupKey, ...others], config);
    }
    let access = resolveGroupPolicy(groupKey, config).barred;
    // Whatever else they share, an MCP server only when each of them has it.
    if (others.length > 0) access = { ...access, mcpServers: limitsOnly([groupKey, ...others], config).mcpServers };
    return opts.once ? this.deps.permissionBroker().withOnceGrants(access, groupKey, sessionKey) : access;
  }

  /** Does a group's own session get the sub-session tools by `subsessions` (internal-server.ts)? Undefined for any other key, and for the owner's equal, whose tools wait for a restart. */
  groupTasksOn(key: string): boolean | undefined {
    if (!isGroupSessionKey(key)) return undefined;
    this.deps.sandboxReload.refresh();
    const policy = resolveGroupPolicy(key, config);
    return policy.own.ownerEquivalent ? undefined : policy.tasks;
  }

  /**
   * What of a group's policy is fixed into its own session when the session is
   * built (its tool list, its prompt), as one comparable string: the
   * live-session manager resumes an idle session built under another. Undefined
   * for any other key, and for the owner's equal, whose session waits for a
   * restart.
   */
  groupSessionLimits(key: string): string | undefined {
    if (!isGroupSessionKey(key)) return undefined;
    this.deps.sandboxReload.refresh();
    const { own } = resolveGroupPolicy(key, config);
    if (own.ownerEquivalent) return undefined;
    // The memory view too: it is in the session's prompt (session-prompt.ts), which a resume rebuilds.
    return JSON.stringify({ deny: [...own.tomoToolsDeny].sort(), fileWrite: own.fileWrite, memory: own.memory });
  }

  /** A group's policy `model` (null: none), which its session is opened with, whatever else the group may do; undefined for any other key. */
  groupSessionModel(key: string): string | null | undefined {
    if (!isGroupSessionKey(key)) return undefined;
    this.deps.sandboxReload.refresh();
    return policyModel(key) ?? null;
  }

  /** Tomo's own tools a group's task may not have (`tomoTools.deny` of the group, read as the gate reads it), its reporting tools aside. None for the owner's tasks. */
  taskToolsDenied(taskKey: string): readonly string[] {
    if (!this.isPrivateMemoryBarred(taskKey)) return [];
    const self: readonly string[] = SUBSESSION_SELF_TOOL_NAMES;
    return this.barredGroupAccess(taskKey, taskKey, { once: false }).tomoToolsDeny.filter((name) => !self.includes(name));
  }

  /** The configured MCP servers a group's own session is given: those its policy names. Undefined for any other key. */
  groupMcpServers(key: string): string[] | undefined {
    if (!isGroupSessionKey(key)) return undefined;
    this.deps.sandboxReload.refresh();
    const allowed = resolveGroupPolicy(key, config).own.mcpServers;
    return Object.keys(config.mcpServers ?? {}).filter((name) => mayUseMcpServer(allowed, name));
  }

  /** May a turn of `groupKey` put something its policy does not cover to the owner? */
  mayAskOwner(sessionKey: string, groupKey: string): boolean {
    return this.barredGroupAccess(sessionKey, groupKey, { once: false }).outside === "ask";
  }

  /**
   * The group whose own chat may manage sub-sessions on the turn in flight on
   * `sessionKey` (`groupPolicies` `subsessions`, permissions/group-policy.ts),
   * or undefined: the key is not such a group's, or another group has a part
   * in the turn. Read on each call, so a switch turned off holds at once.
   */
  groupTaskScope(sessionKey: string): string | undefined {
    if (!isGroupSessionKey(sessionKey)) return undefined;
    this.deps.sandboxReload.refresh();
    if (!resolveGroupPolicy(sessionKey, config).tasks) return undefined;
    // As `fullAccessGroup`: the group's own turn, the owner's delegate, or a turn with no audience (a job, a task's report).
    const live = this.deps.scope.turnAudiences.liveAudiences(sessionKey) ?? [];
    return live.every((a) => a === sessionKey || a === "dm") ? sessionKey : undefined;
  }

  /**
   * The `groupFullAccess` group the turn in flight on `sessionKey` belongs to,
   * or undefined (permissions/group-policy.ts). Such a turn is treated as the
   * owner's own: no bar, the owner's tools and prompt.
   */
  fullAccessGroup(sessionKey: string, agentId?: string): string | undefined {
    const turns = this.deps.scope.turnsFor(sessionKey, agentId);
    const scoped = this.deps.scope.scopedCallerKey(sessionKey, agentId);
    if (!resolveGroupPolicy(scoped, config).own.ownerEquivalent) return undefined;
    // Nothing behind a bar looks at the file on these turns, and an edit that
    // takes the access away (at the next start) has to be told all the same.
    this.deps.sandboxReload.refresh();
    const live = turns.liveAudiences(sessionKey) ?? [];
    return live.every((a) => a === scoped || a === "dm") ? scoped : undefined;
  }

  /** Is `path` already reachable for the group, never grantable, or worth asking the owner about? */
  assessPermission(groupKey: string, sessionKey: string, path: string, access: PermissionAccess): PermissionAssessment {
    return assessGroupPermission(this.barredGroupAccess(sessionKey, groupKey), path, access, groupKey, isGroupSessionKey(sessionKey));
  }

  /** Is `memory/private/` closed to the turn in flight on this session? */
  isPrivateMemoryBarred(sessionKey: string): boolean {
    return privateMemoryBarFor(
      this.isGroupScoped(sessionKey),
      () => this.deps.scope.isOwnAudienceTurn(sessionKey),
      () => this.fullAccessGroup(sessionKey) !== undefined,
    ) !== null;
  }

  /** On this session's turn in flight, must `path` be dropped as an attachment? */
  isAttachmentBarred(sessionKey: string, path: string): boolean {
    const bar = privateMemoryBarFor(
      this.isGroupScoped(sessionKey),
      () => this.deps.scope.isOwnAudienceTurn(sessionKey),
      () => this.fullAccessGroup(sessionKey) !== undefined,
    );
    if (bar === null) return false;
    return attachmentBarredFor(
      path,
      bar,
      sessionKey,
      () => this.deps.scope.scopedCallerKey(sessionKey),
      (groupKey) => this.barredGroupAccess(sessionKey, groupKey),
    );
  }

  /** What this start left out of `groupPolicies` because the disk had changed (config-group-policies.ts). */
  tellWithheldDirectories(): void {
    const withheld = config.groupPolicyStart?.withheld ?? [];
    if (withheld.length === 0) return;
    const t = ownerT("permissions");
    // The closed groups first: that is what the owner will notice.
    const ordered = [...withheld].sort((a, b) => Number(b.closed) - Number(a.closed));
    const lines: string[] = ordered.slice(0, 10).map(({ groupKey, message, closed }) => {
      const vars = { group: this.deps.sessions.getEntry(groupKey)?.chatTitle || groupKey, problem: message };
      return closed ? t("policyWithheldClosed", vars) : t("policyWithheldDirectory", vars);
    });
    if (ordered.length > 10) lines.push(t("policyWithheldMore", { number: ordered.length - 10 }));
    log.warn({ withheld }, "Part of groupPolicies does not fit what is on disk and was left out");
    this.deps.sendNotification(t("policyWithheld", { problems: lines.join("\n") }))
      .catch((err) => log.warn({ err }, "Could not tell the owner about groupPolicies"));
  }

  /**
   * Once for an install: which groups can no longer use the MCP servers they
   * could before that became a setting of each group (agent/group-mcp-notice.ts).
   */
  async tellGroupMcpOff(seen: readonly string[]): Promise<void> {
    const path = groupMcpNoticePath(config.tomoHome);
    if (groupMcpNoticeSettled(path)) return;
    const groups = this.deps.sessions.listActiveEntries().flatMap(({ channelKey: key, chatTitle }) => {
      const chat = isGroupSessionKey(key) ? parseRawSessionKey(key) : null;
      return chat && this.deps.isAllowed(chat.channelName, chat.chatId) ? [{ key, ...(chatTitle ? { title: chatTitle } : {}) }] : [];
    });
    const text = groupMcpNotice(groups, [
      ...Object.keys(config.mcpServers ?? {}),
      ...projectMcpServers(config.workspaceDir),
      // Those only a session knows of; any other name in there may be of a server since removed.
      ...seen.filter((name) => isPluginMcpServer(name) || name.startsWith("claude.ai ")),
    ], config);
    // Not delivered: told at the next start.
    if (text && !await this.deps.notifyOwner(text)) return;
    settleGroupMcpNotice(path);
  }
}
