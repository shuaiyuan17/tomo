/**
 * Which MCP server a call is for, and whether a group may use it
 * (`mcpServers` of its policy, permissions/group-policy.ts). Servers run
 * outside the sandbox with the owner's access, so this is the one thing that
 * keeps a group from them, asked on every call by the private-memory gate.
 * What a group's own session is not started with (sdk-options.ts) only keeps
 * the tools it cannot use out of the model's sight.
 *
 * REFUSED UNLESS NAMED. Servers reach a session from more places than
 * config.json (plugins, the workspace's `.mcp.json`, the owner's claude.ai
 * account), so a call for one nobody listed is refused, known or not.
 *
 * Besides its tools, a server's resources are read with the CLI's own tools
 * (`ReadMcpResourceTool` and its siblings), which name it in `server`. A
 * server's prompts are run by a message that begins with `/mcp__…`, with no
 * tool call; no message of a chat does, Tomo puts its stamp in front
 * (turn-runner.ts). `@server:resource` in a message is not expanded
 * (CLAUDE_CODE_DISABLE_FILE_MENTIONS). tests/e2e/group-mcp.e2e.ts holds the
 * CLI to all three.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "../is-record.js";
import type { ToolCall } from "../runtime/tool-gate.js";
import type { GroupMcpServers } from "../permissions/group-policy.js";
import { BUILT_IN_MCP_SERVER } from "../permissions/policy-config.js";

/** A server's name as the CLI writes it into its tools' names (checked on 2.1.346). */
export function mcpToolServerName(name: string): string {
  const plain = name.replace(/[^A-Za-z0-9_-]/g, "_");
  // A claude.ai connector's: runs of `_` are one, and none at the ends.
  return name.startsWith("claude.ai ") ? plain.replace(/_+/g, "_").replace(/^_|_$/g, "") : plain;
}

/**
 * The servers of the `.mcp.json` files the CLI looks for, in the directory a
 * session runs in and each one above it. One that cannot be read or parsed
 * gives the CLI no server either.
 */
export function projectMcpServers(workspaceDir: string): string[] {
  const names = new Set<string>();
  for (let dir = workspaceDir; ; dir = dirname(dir)) {
    try {
      const file: unknown = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
      if (isRecord(file) && isRecord(file.mcpServers)) for (const name of Object.keys(file.mcpServers)) names.add(name);
    } catch { /* see above */ }
    if (dirname(dir) === dir) return [...names];
  }
}

/** Is `name` one a policy lists a plugin's server by? (As a session shows it, or as the CLI writes it into a tool's name.) */
export function isPluginMcpServer(name: string): boolean {
  return /^plugin[:_]/.test(name);
}

/** Says which servers there are and whether they are up, not what they hold. */
const WAITS_FOR_SERVERS = "WaitForMcpServers";

/** A server's tool, or one of the CLI's own for what servers offer. By name: the CLI has several, and a new one is refused until it is known. */
export function isMcpCall(call: ToolCall): boolean {
  if (typeof call.name !== "string") return false; // the CLI has no tool of such a name
  return call.kind === "mcp" || (call.kind === "other" && call.name !== WAITS_FOR_SERVERS && (call.name.startsWith("mcp__") || call.name.includes("Mcp")));
}

/** May a group with `allowed` use the configured server `name`? */
export function mayUseMcpServer(allowed: GroupMcpServers, name: string): boolean {
  return allowed === "all" || allowed.includes(name);
}

/**
 * Why a group with `allowed` may not make this MCP `call` ({@link isMcpCall}),
 * or null. `configured`: the names in config.json's `mcpServers`, and those
 * of the files the CLI reads by itself ({@link projectMcpServers}).
 */
export function mcpDenial(call: ToolCall, allowed: GroupMcpServers, configured: readonly string[]): string | null {
  if (allowed === "all") return null;
  if (!call.name.startsWith("mcp__")) {
    // Another runtime's name for one of Tomo's own tools.
    if (call.kind === "mcp") return call.server === BUILT_IN_MCP_SERVER ? null : denialText(call.server);
    const server = call.input && typeof call.input === "object" ? (call.input as { server?: unknown }).server : undefined;
    if (typeof server !== "string" || server === "") return NAME_A_SERVER;
    if (server === BUILT_IN_MCP_SERVER) return null;
    return allows((name) => mcpToolServerName(name) === mcpToolServerName(server), allowed, configured) ? null : denialText(server);
  }
  // Matched as a prefix of the whole name, not by where the server's name seems to end: it may hold `__` itself.
  const of = (name: string) => call.name.startsWith(`mcp__${mcpToolServerName(name)}__`);
  if (!configured.some(of) && call.kind === "mcp" && call.server === BUILT_IN_MCP_SERVER) return null;
  return allows(of, allowed, configured) ? null : denialText(call.kind === "mcp" ? call.server : call.name);
}

/**
 * Is every server the call could be for one the group has? Two configured
 * names may be written alike in a tool's name (`a.b` and `a_b`), or one begin
 * like the other (`a` and `a__b`): then both have to be listed. A configured
 * server counts under its own name only; any other also as the CLI writes it.
 */
function allows(matches: (name: string) => boolean, allowed: readonly string[], configured: readonly string[]): boolean {
  const known = configured.filter(matches);
  return known.length > 0 ? known.every((name) => allowed.includes(name)) : allowed.some(matches);
}

const NAME_A_SERVER =
  "Name the MCP server in `server`: on this turn only the servers the owner opened to this group can be used, not all of them at once.";

function denialText(server: string): string {
  return `The MCP server "${server}" is not open to this group, so nothing of it can be used on this turn. Do not look for another way to it. Only the owner can open it, in config.json: its name in \`mcpServers\` of this group's \`groupPolicies\` entry.`;
}
