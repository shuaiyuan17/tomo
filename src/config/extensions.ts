import { z } from "zod";
import { type ExternalMcpServerConfig, inspectExternalMcpServers, mcpEntryFingerprints } from "../mcp/external-config.js";
import type { PluginSpec } from "../agent/plugins.js";
import { describeValue, issues, validated } from "./validate.js";

/**
 * Per MCP server, the environment variables its `mcpServers` entry refers to
 * (`${VAR}` / `$VAR`) that are not set in this process, so they expanded to
 * "". Not a startup blocker: the server is still loaded (it may not need the
 * value), and under launchd the shell's variables are routinely absent, so
 * refusing to start would take all of Tomo down over one server. The daemon
 * logs it at startup and writes it into the startup report; `tomo status` and
 * `tomo doctor` read it from there, because only the daemon's own environment
 * says what the server really got.
 */
const mcpMissingEnv: Record<string, string[]> = {};
export const mcpMissingEnvVars: Readonly<Record<string, readonly string[]>> = mcpMissingEnv;

/** `mcpEntryFingerprints` of the config this process was built from. */
const mcpFingerprints: Record<string, string> = {};
export const mcpConfigFingerprints: Readonly<Record<string, string>> = mcpFingerprints;

/** One line naming each MCP server's unset variables, or undefined when there are none. */
export function mcpMissingEnvNotice(missing: Readonly<Record<string, readonly string[]>> = mcpMissingEnv): string | undefined {
  const entries = Object.entries(missing).filter(([, vars]) => vars.length > 0);
  if (entries.length === 0) return undefined;
  const parts = entries.map(([server, vars]) => `${server} (${vars.join(", ")})`);
  return `MCP servers refer to environment variables that are not set, so they expanded to "": ${parts.join("; ")}. Set them for the Tomo process, or write the value into ~/.tomo/config.json`;
}

export interface McpSettings {
  mcpServers: Record<string, ExternalMcpServerConfig>;
  /** MCP tool allowlist entries for external servers. Defaults to mcp__<server>__* for each server. */
  mcpAllowedTools: string[];
}

/** `mcpServers` / `mcpAllowedTools`, or the older `mcp: { servers, allowedTools }`. Records the fingerprints and unset variables. */
export function parseMcpSettings(file: Record<string, unknown>): McpSettings {
  const mcp = (file.mcp ?? {}) as Record<string, unknown>;
  const mcpInspection = inspectExternalMcpServers(file.mcpServers ?? mcp.servers);
  issues.push(...mcpInspection.problems);
  Object.assign(mcpFingerprints, mcpEntryFingerprints(file.mcpServers ?? mcp.servers));
  Object.assign(mcpMissingEnv, mcpInspection.missingEnv);
  const mcpServers = mcpInspection.servers;
  const mcpAllowedTools = validated(
    "mcpAllowedTools",
    z.array(z.string()),
    file.mcpAllowedTools ?? mcp.allowedTools,
    Object.keys(mcpServers).map((serverName) => `mcp__${serverName}__*`),
  );
  return { mcpServers, mcpAllowedTools };
}

const pluginEntrySchema = z.union([
  z.string().min(1, "expected a non-empty plugin path or name"),
  z
    .object({
      path: z.string().min(1).optional(),
      name: z.string().min(1).optional(),
      skipMcpDiscovery: z.boolean().optional(),
    })
    .refine((o) => Boolean(o.path) !== Boolean(o.name), {
      message: "expected exactly one of `path` or `name`",
    }),
]);

/** Invalid entries are dropped with a configIssues record, as for identities. */
export function parsePlugins(raw: unknown): PluginSpec[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    issues.push(`plugins: expected an array (got ${describeValue(raw)}; ignoring)`);
    return [];
  }
  const specs: PluginSpec[] = [];
  for (const [index, entry] of raw.entries()) {
    const parsed = pluginEntrySchema.safeParse(entry);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((issue) => issue.message).join("; ");
      issues.push(`plugins[${index}]: ${detail} (got ${describeValue(entry)}; dropping the entry)`);
      continue;
    }
    const value = parsed.data;
    if (typeof value === "string") {
      specs.push({ ref: value });
    } else if (value.path) {
      specs.push({ ref: value.path, isPath: true, ...(value.skipMcpDiscovery ? { skipMcpDiscovery: true } : {}) });
    } else {
      specs.push({ ref: value.name!, isPath: false, ...(value.skipMcpDiscovery ? { skipMcpDiscovery: true } : {}) });
    }
  }
  return specs;
}
