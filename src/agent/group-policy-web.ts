/**
 * The group permissions page's side of the daemon: which groups there are, what
 * each may do, and the two writes (permissions/policy-edit.ts). A group is
 * named to the browser by its session id there, never by its key.
 */
import { isWholeGroupKey } from "../config-group-policies.js";
import { log } from "../logger.js";
import { resolveGroupPolicy, type GroupPolicySettings } from "../permissions/group-policy.js";
import { BUILT_IN_MCP_SERVER, policySettings, type PolicyPlaces } from "../permissions/policy-config.js";
import { groupPolicyState, groupsNamed, moveGroupPolicy, placesForFile, readConfigFile, saveGroupPolicy, type PolicyEditConfig, type PolicySaveResult } from "../permissions/policy-edit.js";
import type { GroupSandboxReload } from "../permissions/sandbox-reload.js";
import { isRecord } from "../is-record.js";
import { parseRawSessionKey } from "../sessions/keys.js";
import { webSessionId } from "../web/owner.js";
import type { GroupPolicyMoveInput, GroupPolicySaveInput, WebGroupPolicies, WebGroupPolicy, WebGroupPolicySaveResult, WebPolicyServer } from "../web/protocol.js";
import { isPluginMcpServer, projectMcpServers } from "./mcp-access.js";

/** How long one look through the disk serves the page's reads. A save always looks again. */
const PLACES_FOR_READS_MS = 30_000;

export interface GroupPolicyWebDeps {
  configPath: string;
  backupPath: string;
  config: PolicyEditConfig & GroupPolicySettings;
  reload: Pick<GroupSandboxReload, "refresh" | "problems">;
  /** The groups Tomo has a conversation with. */
  groups(): Array<{ key: string; title?: string }>;
  /** The servers live sessions report. */
  liveServers(): Promise<string[]>;
  /** The owner changed a group's entry in config.json here (undefined: none). */
  changed?(key: string, title: string | undefined, before: unknown, after: unknown): void;
  now?(): number;
}

export class GroupPolicyWeb {
  private readonly startedWith: (key: string) => "all" | readonly string[];
  private places: { at: number; of: string; value: PolicyPlaces } | undefined;

  constructor(private readonly deps: GroupPolicyWebDeps) {
    const { groupPolicies, groupSandbox, groupShellAllowlist, groupFullAccess } = deps.config;
    const start = structuredClone({ groupPolicies, groupSandbox, groupShellAllowlist, groupFullAccess });
    this.startedWith = (key) => resolveGroupPolicy(key, start).own.mcpServers;
  }

  async view(): Promise<WebGroupPolicies> {
    const live = await this.deps.liveServers().catch((): string[] => []);
    const file = readConfigFile(this.deps.configPath);
    if (file === null) return { readable: false, inForce: false, problems: [], groups: [], servers: [] };
    this.deps.reload.refresh();
    const groups = this.groups(file);
    const project = projectMcpServers(this.deps.config.workspaceDir);
    const places = this.placesForReads(file);
    const foundByCli = [...new Set([...project, ...live.filter(isPluginMcpServer)])];
    const owners = this.deps.config.groupFullAccess ?? [];
    return {
      readable: true,
      inForce: this.deps.reload.problems.length === 0,
      problems: this.deps.reload.problems.slice(0, 5).map((text) => groups.reduce((said, { key, title }) => said.replaceAll(key, title || `…${key.slice(-4)}`), text).slice(0, 400)),
      servers: knownServers(file, project, live),
      groups: groups.map(({ key, title }): WebGroupPolicy => {
        const state = groupPolicyState(file, key, this.deps.config, places, groups.length > 1);
        const { channelName: channel, chatId } = parseRawSessionKey(key)!;
        // What its session can have of a plugin or `.mcp.json` is settled when Tomo starts.
        const had = this.startedWith(key);
        const opened = policySettings(state.entry).mcpServers;
        return {
          id: webSessionId(key), title: title || null, channel, tail: chatId.replace(/[^\p{L}\p{N}]/gu, "").slice(-4),
          ...state,
          restart: state.source !== "older" && owners.includes(key) !== (state.entry.preset === "owner") ? "access"
            : had !== "all" && (opened === "all" ? foundByCli : opened).some((name) => !had.includes(name) && foundByCli.includes(name)) ? "servers" : null,
        };
      }),
    };
  }

  save(id: string, input: GroupPolicySaveInput): WebGroupPolicySaveResult {
    return this.write(id, "save", (key, target) => saveGroupPolicy(target, key, input));
  }

  move(id: string, input: GroupPolicyMoveInput): WebGroupPolicySaveResult {
    return this.write(id, "move", (key, target, several) => moveGroupPolicy(target, key, input, several));
  }

  private write(id: string, op: "save" | "move", run: (key: string, target: Parameters<typeof saveGroupPolicy>[0], several: boolean) => PolicySaveResult): WebGroupPolicySaveResult {
    try {
      const file = readConfigFile(this.deps.configPath);
      if (file === null) return { ok: false, error: "config_unreadable" };
      const groups = this.groups(file);
      const group = groups.find(({ key }) => webSessionId(key) === id);
      if (group === undefined) return { ok: false, error: "not_found" };
      const { key, title } = group;
      // An edit by hand not looked at yet is in force before this one is.
      this.deps.reload.refresh();
      const result = run(key, { configPath: this.deps.configPath, backupPath: this.deps.backupPath, config: this.deps.config }, groups.length > 1);
      this.places = undefined;
      if (!result.ok) return result;
      log.info({ op, group: key, entry: result.entry }, "A group's policy was changed from the web page");
      this.deps.changed?.(key, title, entryOf(file, key), entryOf(readConfigFile(this.deps.configPath), key));
      this.deps.reload.refresh();
      return { ok: true, inForce: this.deps.reload.problems.length === 0 };
    } catch (err) {
      log.error({ err, op }, "Could not write config.json for a group's policy from the web page");
      return { ok: false, error: "persist_failed" };
    }
  }

  /** Those with a conversation, then those only config.json names. */
  private groups(file: Record<string, unknown>): Array<{ key: string; title?: string }> {
    const talking = this.deps.groups().filter(({ key }) => isWholeGroupKey(key));
    const known = new Set(talking.map(({ key }) => key));
    return [...talking, ...groupsNamed(file).filter((key) => isWholeGroupKey(key) && !known.has(key)).map((key) => ({ key }))];
  }

  private placesForReads(file: Record<string, unknown>): PolicyPlaces {
    const now = (this.deps.now ?? Date.now)();
    const of = JSON.stringify(file);
    if (this.places?.of !== of || now - this.places.at > PLACES_FOR_READS_MS) this.places = { at: now, of, value: placesForFile(this.deps.config, file) };
    return this.places.value;
  }
}

function entryOf(file: Record<string, unknown> | null, key: string): unknown {
  return isRecord(file?.groupPolicies) ? file.groupPolicies[key] : undefined;
}

function knownServers(file: Record<string, unknown>, project: readonly string[], live: readonly string[]): WebPolicyServer[] {
  const map = file.mcpServers ?? (isRecord(file.mcp) ? file.mcp.servers : undefined);
  const out = new Map<string, WebPolicyServer["from"]>();
  const add = (name: string, from: WebPolicyServer["from"]) => { if (name !== BUILT_IN_MCP_SERVER && !out.has(name)) out.set(name, from); };
  for (const name of isRecord(map) ? Object.keys(map) : []) add(name, "config");
  for (const name of project) add(name, "project");
  for (const name of live) add(name, name.startsWith("claude.ai ") ? "claudeai" : isPluginMcpServer(name) ? "plugin" : "session");
  return [...out].map(([name, from]) => ({ name, from }));
}
