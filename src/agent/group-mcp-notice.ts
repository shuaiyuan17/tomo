/**
 * The one message about MCP servers having become a per-group setting that is
 * off by default (#1028): a group that could use the owner's servers until
 * the update can no longer, and the owner is told which, and how to open one.
 *
 * Told once for an install. The marker file is written when the message has
 * been delivered, or when there was nobody to tell about: a group or a server
 * that comes later never had the other.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomicSync } from "../fs-utils.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { resolveGroupPolicy, type GroupPolicySettings } from "../permissions/group-policy.js";
import { BUILT_IN_MCP_SERVER } from "../permissions/policy-config.js";

export function groupMcpNoticePath(tomoHome: string): string {
  return join(tomoHome, "data", "group-mcp-notice.json");
}

/** Has the owner been told, or was there nothing to tell? */
export function groupMcpNoticeSettled(path: string): boolean {
  return existsSync(path);
}

export function settleGroupMcpNotice(path: string, now = Date.now()): void {
  mkdirSync(dirname(path), { recursive: true });
  writeJsonAtomicSync(path, { at: now }, { mode: 0o600 });
}

const MOST_GROUPS = 10;

/**
 * The message, or null when no group lost anything. `groups`: the groups
 * Tomo has a conversation with. `servers`: what their sessions could reach,
 * the claude.ai connectors only while the group was summoned.
 * A group whose entry lists servers is as the owner wants it already.
 */
export function groupMcpNotice(
  groups: readonly { key: string; title?: string }[],
  servers: readonly string[],
  settings: GroupPolicySettings,
): OwnerText | null {
  const names = [...new Set(servers)].filter((name) => name !== BUILT_IN_MCP_SERVER);
  const lost = groups.filter(({ key }) =>
    settings.groupPolicies?.[key]?.mcpServers === undefined && resolveGroupPolicy(key, settings).own.mcpServers !== "all");
  if (names.length === 0 || lost.length === 0) return null;
  const t = ownerT("permissions");
  const lines = lost.slice(0, MOST_GROUPS).map(({ key, title }) => `- ${title ? `${title} (${key})` : key}`);
  if (lost.length > MOST_GROUPS) lines.push(t("groupMcpMore", { number: lost.length - MOST_GROUPS }));
  const first = lost.find(({ key }) => !settings.groupSandbox?.groups?.[key]) ?? lost[0]!;
  const vars = {
    groups: lines.join("\n"),
    servers: names.map((name) => (name.startsWith("claude.ai ") ? t("groupMcpWhileSummoned", { name }) : name)).join(", "),
    example: JSON.stringify({ groupPolicies: { [first.key]: { mcpServers: [names[0]] } } }, null, 2),
  };
  return lost.some(({ key }) => settings.groupSandbox?.groups?.[key]) ? t("groupMcpOffMove", vars) : t("groupMcpOff", vars);
}
